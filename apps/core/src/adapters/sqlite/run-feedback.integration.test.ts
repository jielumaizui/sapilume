import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelTransport } from '../remote-model/openai-compatible-transport.js';
import { RunFeedbackCommand, type RunFeedbackCheckpoint } from '../../application/run-feedback-command.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex } from '../../test-support/portable-archive-test-support.js';
import { openDatabase } from './database.js';
import { runMigrations } from './migrations.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture(modelTransport?: ModelTransport, compiled = false) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-run-feedback-integration-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  // This integration case executes the just-built production entry. Source and
  // dist declare the same SQLite class twice, so its private members are
  // nominally distinct to TypeScript even though the runtime contract is the
  // output of this exact tree.
  const start = compiled ? ((await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore) : startCore;
  const core = await start({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    modelTransport,
  });
  cores.push(core);
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('Codex test registration missing');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'feedback-turn',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'feedback-installation',
    agentSessionGeneration: 1,
    nativeSessionId: 'feedback-session',
    nativeTurnId: 'feedback-native-turn',
  }).record;
  return { core, dataDir, run, connection };
}

const cognitionModelTransport: ModelTransport = async (_url, init) => {
  const body = JSON.parse(init.body) as { model: string; messages: Array<{ content: string }> };
  const request = JSON.parse(body.messages[1]!.content) as {
    spans: Array<{ spanId: string; sourceRevisionId: string; text: string }>;
  };
  const span = request.spans[0];
  if (span === undefined) throw new Error('synthetic cognition request has no span');
  return new Response(
    JSON.stringify({
      model: body.model,
      system_fingerprint: 'run-feedback-a21-fixture',
      choices: [
        {
          message: {
            content: JSON.stringify({
              interpretations: [
                {
                  statement: span.text,
                  type: 'UserDirective',
                  targetSpanIds: [span.spanId],
                  sourceRevisionIds: [span.sourceRevisionId],
                  applicability: {
                    summary: 'future task collaboration',
                    activities: ['task collaboration'],
                    objects: [],
                    toolsTechnologies: [],
                    environments: [],
                    audiences: [],
                  },
                  allowedInfluence: ['RETRIEVAL', 'PLANNING'],
                  temporalValidity: { kind: 'STANDING' },
                  assertionStatus: 'AUTO_DERIVED',
                  confidence: 0.9,
                  rationaleSummary: 'synthetic evidence-bound response',
                  relations: [],
                },
              ],
            }),
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

async function drainMaintenance(core: RunningCore): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] })) === 0) return;
  }
  throw new Error('maintenance work did not drain within the bounded test passes');
}

describe('Run feedback owner transaction', () => {
  it.each<RunFeedbackCheckpoint>(['GRANT_WRITTEN', 'SOURCE_WRITTEN', 'LINK_WRITTEN'])('rolls back every owner when %s fails', async (checkpoint) => {
    const { core, run } = await fixture();
    const command = new RunFeedbackCommand({
      transact: <T>(operation: () => T): T => core.stack.db.transaction(operation),
      dataLifecycle: core.stack.dataLifecycle,
      sourceEvidence: core.stack.sourceEvidence,
      agentRuntime: core.stack.agentRuntime,
      context: core.stack.context,
      checkpoint: (current) => {
        if (current === checkpoint) throw new Error(`fault:${checkpoint}`);
      },
    });
    expect(() =>
      command.record({
        userId: core.stack.userControl.getState().userId,
        runId: run.runId,
        exposureId: null,
        commandId: '11111111-1111-4111-8111-111111111111',
        text: 'feedback',
      }),
    ).toThrow(`fault:${checkpoint}`);
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind='USER_COMMAND_CAPTURE'`)?.count).toBe(0);
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_sources WHERE source_kind='USER_COMMAND'`)?.count).toBe(0);
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind='USER_FEEDBACK'`)?.count).toBe(0);
    expect(core.stack.agentRuntime.findRun(run.runId)?.revision).toBe(run.revision);
  });

  it('creates one exact grant, one body and one link, then replays without duplication', async () => {
    const { core, run } = await fixture();
    const cognitionOperationsBefore = core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_operations')?.count;
    const input = {
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: '55555555-5555-4555-8555-555555555555',
      text: 'Keep this result for later.',
    };
    const first = core.stack.runFeedback.record(input);
    expect(first).toMatchObject({ created: true, state: 'ACTIVE', runRevision: run.revision + 1 });
    const grant = core.stack.dataLifecycle.listCurrentGrantedGrants('USER_COMMAND_CAPTURE', input.userId)[0];
    expect(grant?.scope).toEqual(exactDataUseScope({ source: first.sourceId, operation: input.commandId }));
    expect(core.stack.runFeedback.record(input)).toEqual({ ...first, created: false });
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind='USER_COMMAND_CAPTURE'`)?.count).toBe(1);
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_sources WHERE source_kind='USER_COMMAND'`)?.count).toBe(1);
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind='USER_FEEDBACK'`)?.count).toBe(1);
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE', 'MODEL', 'MAINTENANCE'] });
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_operations')?.count).toBe(cognitionOperationsBefore);
    expect(() => core.stack.runFeedback.record({ ...input, text: 'different' })).toThrowError(expect.objectContaining({ code: 'RUN_FEEDBACK_CONFLICT' }));
    expect(() => core.stack.runFeedback.record({ ...input, commandId: '66666666-6666-4666-8666-666666666666', exposureId: 'other-run-exposure' })).toThrowError(
      expect.objectContaining({ code: 'RUN_FEEDBACK_TARGET_MISMATCH' }),
    );
  });

  it('links one typed outcome to two Runs, rejects a changed retry, and revises the same Source with CAS', async () => {
    const { core, run, connection } = await fixture();
    const second = core.stack.agentRuntime.ensureNativeRun({
      turnId: 'feedback-second-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'feedback-session',
      nativeTurnId: 'feedback-second-native-turn',
    }).record;
    const feedback = {
      kind: 'TaskOutcomeFeedbackV1' as const,
      feedbackId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      runIds: [run.runId, second.runId],
      primaryExposureId: null,
      contextHelpfulness: 'NOT_HELPFUL' as const,
      taskOutcome: 'PARTIAL' as const,
      reasonCodes: ['MISSING_CONTEXT' as const],
      itemJudgments: [],
      note: 'The result missed the active instruction.',
      reportedBy: 'USER' as const,
    };
    const input = {
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      commandId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      expectedFeedbackRevision: 0,
      feedback,
    };
    const first = core.stack.runFeedback.record(input);
    expect(first).toMatchObject({ created: true, runIds: feedback.runIds, feedbackRevision: 1 });
    expect(core.stack.runFeedback.record(input)).toEqual({ ...first, created: false });
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE command_id = ?`, input.commandId)?.count).toBe(2);
    expect(() =>
      core.stack.runFeedback.record({
        ...input,
        feedback: { ...feedback, runIds: [run.runId] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'RUN_FEEDBACK_CONFLICT' }));
    const revised = core.stack.runFeedback.record({
      ...input,
      commandId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expectedFeedbackRevision: 1,
      feedback: { ...feedback, contextHelpfulness: 'HARMFUL', note: 'Correction after review.' },
    });
    expect(revised).toMatchObject({ created: true, sourceId: first.sourceId, feedbackRevision: 2 });
    expect(revised.sourceRevisionId).not.toBe(first.sourceRevisionId);
    expect(core.stack.agentRuntime.feedbackCountsForRuns([run.runId, second.runId]).get(run.runId)).toBe(1);
    expect(() =>
      core.stack.runFeedback.record({
        ...input,
        commandId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        expectedFeedbackRevision: 2,
        feedback: { ...feedback, runIds: [run.runId], note: 'Cannot silently change associated Runs.' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'RUN_FEEDBACK_CONFLICT' }));
    expect(() =>
      core.stack.runFeedback.record({
        ...input,
        commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        expectedFeedbackRevision: 1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'RUN_FEEDBACK_CONFLICT' }));
  });

  it('links twenty Runs once and rejects a twenty-first or a deleted member atomically', async () => {
    const { core, run, connection } = await fixture();
    const runs = [
      run,
      ...Array.from(
        { length: 20 },
        (_, index) =>
          core.stack.agentRuntime.ensureNativeRun({
            turnId: `feedback-group-turn-${index}`,
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: 'feedback-installation',
            agentSessionGeneration: 1,
            nativeSessionId: 'feedback-session',
            nativeTurnId: `feedback-group-native-turn-${index}`,
          }).record,
      ),
    ];
    const userId = core.stack.userControl.getState().userId;
    const feedback = {
      kind: 'TaskOutcomeFeedbackV1' as const,
      feedbackId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      runIds: runs.slice(0, 20).map(({ runId }) => runId),
      primaryExposureId: null,
      contextHelpfulness: null,
      taskOutcome: 'PARTIAL' as const,
      reasonCodes: [],
      itemJudgments: [],
      note: '',
      reportedBy: 'USER' as const,
    };
    const input = {
      userId,
      runId: run.runId,
      commandId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      expectedFeedbackRevision: 0,
      feedback,
    };
    expect(() => core.stack.runFeedback.record({ ...input, feedback: { ...feedback, runIds: runs.map(({ runId }) => runId) } })).toThrowError(
      expect.objectContaining({ code: 'RUN_FEEDBACK_INVALID' }),
    );
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_user_command_receipts`)?.count).toBe(0);
    const saved = core.stack.runFeedback.record(input);
    expect(saved.runIds).toHaveLength(20);
    expect(core.stack.runFeedback.record(input)).toEqual({ ...saved, created: false });
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind='USER_FEEDBACK'`)?.count).toBe(20);

    const deleted = runs[19]!;
    core.stack.db.transaction(() =>
      core.stack.dataLifecycle.beginAgentRunDeletion({
        operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        runId: deleted.runId,
        runKey: deleted.runKey,
        requestFingerprint: createHash('sha256').update('feedback-deletion-test').digest('hex'),
      }),
    );
    expect(() =>
      core.stack.runFeedback.record({
        ...input,
        commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        expectedFeedbackRevision: 1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'RUN_FEEDBACK_RUN_DELETED' }));
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_user_command_receipts`)?.count).toBe(1);
    expect(core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind='USER_FEEDBACK'`)?.count).toBe(20);
  });

  it('round-trips the production feedback Source without restoring Run links or command grants', async () => {
    const { core } = await fixture();
    const input = {
      userId: core.stack.userControl.getState().userId,
      runId: core.stack.agentRuntime.listRuns({ agentRegistrationId: null, state: null, after: null, limit: 1 }).runs[0]!.runId,
      exposureId: null,
      commandId: '77777777-7777-4777-8777-777777777777',
      text: 'Portable feedback body with an exact user role.',
    };
    const feedback = core.stack.runFeedback.record(input);
    const preview = await core.stack.portableArchive.createPreview({
      operationId: '88888888-8888-4888-8888-888888888888',
      userId: input.userId,
      nowMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });
    const archivePath = join(roots[roots.length - 1]!, 'feedback.sappa');
    await core.stack.portableArchive.export({
      operationId: preview.operationId,
      passphrase: 'portable feedback passphrase',
      destinationPath: archivePath,
      nowMs: Date.now(),
    });

    const restoredRoot = mkdtempSync(join(tmpdir(), 'sapilume-run-feedback-restored-'));
    roots.push(restoredRoot);
    const restored = openDatabase(join(restoredRoot, 'sapilume.db'), 1_000);
    try {
      runMigrations(restored, defaultMigrationsDir);
      await restorePortableArchiveToStaging({
        database: restored,
        readModelPublication: baselineReadModelPublication,
        chunks: [readFileSync(archivePath)],
        passphrase: 'portable feedback passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: Date.now(),
        targetRestoreEpoch: 0,
        installation: {
          installationId: 'feedback-restore-installation',
          controlCenterPort: 43119,
          dataGenerationId: 'feedback-restore-generation',
          activePairBindingId: 'feedback-restore-binding',
        },
      });
      expect(
        restored
          .get<{ payload: Buffer }>(
            `SELECT content.payload
             FROM se_source_revisions AS revision
             JOIN se_content_objects AS content ON content.content_id = revision.content_id
             WHERE revision.source_revision_id = ?`,
            feedback.sourceRevisionId,
          )
          ?.payload.toString('utf8'),
      ).toBe(input.text);
      expect(
        restored.get(
          `SELECT source.source_kind, revision.revision_kind, evidence.role
           FROM se_sources AS source
           JOIN se_source_revisions AS revision ON revision.source_id = source.source_id
           JOIN se_evidence AS evidence ON evidence.source_revision_id = revision.source_revision_id
           WHERE source.source_id = ?`,
          feedback.sourceId,
        ),
      ).toEqual({ source_kind: 'USER_COMMAND', revision_kind: 'USER_COMMAND_RECORDED', role: 'USER' });
      expect(restored.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_fact_links`)?.count).toBe(0);
      expect(restored.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ar_run_coordination_records`)?.count).toBe(0);
      expect(restored.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind='USER_COMMAND_CAPTURE'`)?.count).toBe(0);
    } finally {
      restored.close();
    }
  });

  it('keeps feedback local until an explicit cognition command makes it available to a later Run', async () => {
    const { core, connection } = await fixture(cognitionModelTransport, true);
    const userId = core.stack.userControl.getState().userId;
    const contextGrant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    await drainMaintenance(core);
    const oldInput = {
      turnId: 'feedback-a21-old-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'feedback-a21-session',
      nativeTurnId: 'feedback-a21-old-native-turn',
    } as const;
    const oldDelivery = await core.stack.agentRuntime.requestContextForRun(
      {
        ...oldInput,
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: 'A task before the feedback becomes cognition.',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(oldDelivery.delivery.outcome).toBe('EMPTY');
    const feedbackText = 'Always preserve exact feedback ownership across task handoffs.';
    const feedback = core.stack.runFeedback.record({
      userId,
      runId: oldDelivery.record.runId,
      exposureId: oldDelivery.delivery.exposureId,
      commandId: '99999999-9999-4999-8999-999999999999',
      text: feedbackText,
    });
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE', 'MODEL', 'MAINTENANCE'] });
    expect(core.stack.cognition.listCurrentRevisionRefs()).toEqual([]);

    const profile = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'run-feedback-a21-model',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
    });
    await core.stack.modelProfiles.smokeModelProfile({ role: 'LLM', profileId: profile.profileId, expectedGeneration: profile.generation });
    const active = await core.stack.modelProfiles.activateModelProfile({
      role: 'LLM',
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
    });
    const denied = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: 'Remember this feedback for future tasks.',
      callerIdempotencyKey: 'feedback-a21-model-denied',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [feedback.evidenceSpanId] },
    });
    expect(denied).toMatchObject({ outcome: 'FINAL', finalResult: 'MODEL_PERMISSION_REQUIRED', cognitionId: null });

    core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: active.profileId,
        profileGeneration: active.generation,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: active.destinationFingerprint,
      }),
    });
    const remembered = await core.stack.commandRouter.submitBrowserCommand({
      kind: 'REMEMBER',
      commandText: 'Remember this feedback for future tasks.',
      callerIdempotencyKey: 'feedback-a21-remembered',
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [feedback.evidenceSpanId] },
    });
    expect(remembered).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED', cognitionId: expect.any(String) });
    const cognitionId = remembered.cognitionId;
    if (cognitionId === null) throw new Error('saved cognition has no identity');
    const cognition = core.stack.cognition.inspectCurrentCognition(cognitionId);
    expect(cognition?.revision).toMatchObject({ statement: feedbackText, type: 'UserDirective' });
    const revisionId = cognition?.revision.revisionId;
    if (revisionId === undefined) throw new Error('saved cognition has no current revision');
    await drainMaintenance(core);

    const nextInput = {
      ...oldInput,
      turnId: 'feedback-a21-next-turn',
      nativeTurnId: 'feedback-a21-next-native-turn',
    };
    const nextDelivery = await core.stack.agentRuntime.requestContextForRun(
      {
        ...nextInput,
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: feedbackText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(nextDelivery).toMatchObject({ delivery: { outcome: 'PREPARED' }, content: expect.stringContaining(feedbackText) });
    expect(core.stack.agentRuntime.inspectRun(nextDelivery.record.runId)?.facts).toContainEqual(
      expect.objectContaining({ kind: 'CONTEXT_COGNITION', exposureId: nextDelivery.delivery.exposureId, cognitiveRevisionId: revisionId }),
    );
    expect(core.stack.agentRuntime.inspectRun(oldDelivery.record.runId)?.exposures).toContainEqual(expect.objectContaining(oldDelivery.delivery));

    const deletionTarget = core.stack.sourceEvidence.findSourceDeletionTarget(feedback.sourceId);
    if (deletionTarget === null) throw new Error('feedback deletion target missing');
    const deletionPreview = await core.stack.sourceDeletionCommands.previewCascade({
      requestId: 'feedback-a21-delete-preview',
      userId,
      sourceId: feedback.sourceId,
      expectedSourceGeneration: deletionTarget.sourceGeneration,
    });
    await core.stack.sourceDeletionCommands.confirmCascade({ previewId: deletionPreview.previewId, userId, sourceId: feedback.sourceId });
    await drainMaintenance(core);
    expect(core.stack.cognition.inspectCurrentCognition(cognitionId)).toBeNull();
    expect(core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [feedback.evidenceSpanId] }).spans).toEqual([
      expect.objectContaining({
        evidenceSpanId: feedback.evidenceSpanId,
        quote: '',
        eligibleForCognition: false,
        eligibleForContext: false,
      }),
    ]);
    expect(core.stack.agentRuntime.inspectRun(oldDelivery.record.runId)?.facts).toContainEqual(
      expect.objectContaining({ kind: 'USER_FEEDBACK', sourceId: feedback.sourceId, evidenceSpanId: feedback.evidenceSpanId }),
    );
  });
});
