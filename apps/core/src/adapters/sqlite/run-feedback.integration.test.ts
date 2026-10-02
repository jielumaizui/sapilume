import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelTransport } from '../remote-model/remote-model-transport.js';
import { RunFeedbackCommand, type RunFeedbackCheckpoint } from '../../application/run-feedback-command.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { selectContextLines, type ContextSelectionLine } from '../../modules/context/context-policy-selection.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex } from '../../test-support/portable-archive-test-support.js';
import { openDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { verifyBoundedEvolutionHistoryCleanup, verifyContextEvolutionContinuation } from '../../test-support/p4-context-evolution-continuation.js';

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

const cognitionTransport =
  (cognitionType: 'UserDirective' | 'WorldClaim'): ModelTransport =>
  async (_url, init) => {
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
                    type: cognitionType,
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
                    allowedInfluence: cognitionType === 'UserDirective' ? ['RETRIEVAL', 'PLANNING'] : ['RETRIEVAL'],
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
const cognitionModelTransport = cognitionTransport('UserDirective');

async function drainMaintenance(core: RunningCore): Promise<void> {
  await vi.waitUntil(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      return core.stack.cognitionLexicalIndex.projectionStatus().isCurrent;
    },
    { timeout: 2_000, interval: 1 },
  );
}

function droppedContextRevision(core: RunningCore, packId: string, baseline: 100 | 75, candidate: 75 | 50): string {
  const row = core.stack.db.get<{ metadata_json: string }>('SELECT metadata_json FROM ct_context_selection_frames WHERE pack_id = ?', packId);
  if (row === undefined) throw new Error('Context frame missing from real Pack');
  const frame = JSON.parse(row.metadata_json) as {
    candidates: (ContextSelectionLine & { selected: boolean })[];
    maxItems: number;
    outputBudgetChars: number;
  };
  const first = selectContextLines({
    candidates: frame.candidates,
    maxItems: frame.maxItems,
    maxChars: frame.outputBudgetChars,
    optionalBudgetPercent: baseline,
  });
  const next = selectContextLines({
    candidates: frame.candidates,
    maxItems: frame.maxItems,
    maxChars: frame.outputBudgetChars,
    optionalBudgetPercent: candidate,
  });
  expect(frame.candidates.filter((item) => item.selected).map((item) => item.revisionId)).toEqual(first.selectedRevisionIds);
  const dropped = first.selectedRevisionIds.find((revisionId) => !next.selectedRevisionIds.includes(revisionId));
  if (dropped === undefined) throw new Error('synthetic corpus did not produce an adjacent-budget contrast');
  return dropped;
}

describe('Run feedback owner transaction', () => {
  it('keeps programme stop available when ordinary EV command receipts are full', async () => {
    const { core } = await fixture();
    const firstCommandId = '12121212-1212-4212-8212-121212121212';
    expect(core.stack.evolution.configure({ commandId: firstCommandId, expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 })).toBe(1);
    expect(core.stack.configurationCatalog.evolutionSettings()).toMatchObject({ mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    expect(core.stack.db.all<{ name: string }>("PRAGMA table_info('ev_programme')").map((column) => column.name)).not.toContain('enabled');
    expect(core.stack.db.all<{ name: string }>("PRAGMA table_info('ev_programme')").map((column) => column.name)).not.toContain('daily_remote_attempt_budget');
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.db.run(
      `WITH RECURSIVE ordinal(value) AS (
         SELECT 1 UNION ALL SELECT value + 1 FROM ordinal WHERE value < 999
       ) INSERT INTO ev_command_receipts (
         command_id, programme_id, kind, fingerprint, result_ref, command_generation, created_at_ms
       ) SELECT 'synthetic-' || value, ?, 'CONFIGURE', 'synthetic', '1', 1, 1 FROM ordinal`,
      programmeId,
    );
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_command_receipts')?.count).toBe(1_000);
    expect(() =>
      core.stack.evolution.configure({
        commandId: '13131313-1313-4313-8313-131313131313',
        expectedRevision: 1,
        mode: 'BOUNDED_AUTO' as const,
        remoteAttemptBudget: 1,
      }),
    ).toThrow('EVOLUTION_COMMAND_CAPACITY');
    expect(core.stack.evolution.summary()).toMatchObject({ mode: 'BOUNDED_AUTO' as const, revision: 1, remoteAttemptBudget: 0 });
    const stop = { commandId: '14141414-1414-4414-8414-141414141414', expectedRevision: 1, mode: 'ARRANGE_ONLY' as const, remoteAttemptBudget: 0 };
    expect(core.stack.evolution.configure(stop)).toBe(2);
    expect(core.stack.evolution.configure(stop)).toBe(2);
    expect(core.stack.evolution.summary()).toMatchObject({ mode: 'ARRANGE_ONLY' as const, revision: 2, remoteAttemptBudget: 0 });
    expect(core.stack.configurationCatalog.evolutionSettings()).toMatchObject({ mode: 'ARRANGE_ONLY' as const, remoteAttemptBudget: 0 });
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_command_receipts')?.count).toBe(1_000);
  });

  it('scans only authorised typed feedback metadata and retracts a revised Context issue', async () => {
    const { core, run, connection } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    expect(core.stack.evolution.summary()).toMatchObject({
      mode: 'ARRANGE_ONLY' as const,
      canLearn: false,
      canUseValidated: false,
      revision: 0,
      remoteAttemptBudget: 0,
      signalCount: 0,
    });
    expect(
      core.stack.evolution.configure({
        commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        expectedRevision: 0,
        mode: 'BOUNDED_AUTO' as const,
        remoteAttemptBudget: 0,
      }),
    ).toBe(1);
    const programmeId = core.stack.evolution.summary().programmeId!;
    const feedback = {
      kind: 'TaskOutcomeFeedbackV1' as const,
      feedbackId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      runIds: [run.runId],
      primaryExposureId: null,
      contextHelpfulness: 'NOT_HELPFUL' as const,
      taskOutcome: 'PARTIAL' as const,
      reasonCodes: ['TOO_LONG' as const],
      itemJudgments: [],
      note: 'private feedback note',
      reportedBy: 'USER' as const,
    };
    core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      expectedFeedbackRevision: 0,
      feedback,
    });
    const bodyRead = vi.spyOn(core.stack.sourceEvidence, 'readEvolutionFeedback');
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'PERMISSION_REQUIRED', inserted: 0 });
    expect(bodyRead).not.toHaveBeenCalled();
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED', scanned: 1, inserted: 1 });
    expect(bodyRead).toHaveBeenCalledTimes(1);
    expect(core.stack.evolution.summary().signalCount).toBe(1);
    expect(core.stack.db.get<{ kind: string }>('SELECT kind FROM ev_signals')).toEqual({ kind: 'TOO_LONG' });
    expect(JSON.stringify(core.stack.db.all('SELECT * FROM ev_signals'))).not.toContain(feedback.note);
    core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: '99999999-9999-4999-8999-999999999999',
      expectedFeedbackRevision: 1,
      feedback: { ...feedback, reasonCodes: ['MISSING_CONTEXT'], note: 'revised private note' },
    });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED', scanned: 1, inserted: 1 });
    expect(core.stack.evolution.summary().signalCount).toBe(1);
    expect(core.stack.db.get<{ kind: string }>('SELECT kind FROM ev_signals')).toEqual({ kind: 'MISSING_CONTEXT' });
    core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'PERMISSION_REQUIRED', inserted: 0 });
  });

  it('advances the real maintenance scan through bounded historical evaluation cleanup', async () => {
    const { core, connection } = await fixture();
    verifyBoundedEvolutionHistoryCleanup(core, connection);
  });

  it('clears Evolution signals before deleting their Run and keeps the feedback Source', async () => {
    const { core, run, connection } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    const recorded = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [run.runId],
        primaryExposureId: null,
        contextHelpfulness: 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [],
        note: 'remain in SourceEvidence',
        reportedBy: 'USER',
      },
    });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ inserted: 1 });
    expect(core.stack.evolution.summary().signalCount).toBe(1);
    const operationId = randomUUID();
    core.stack.db.transaction(() =>
      core.stack.dataLifecycle.beginAgentRunDeletion({
        operationId,
        runId: run.runId,
        runKey: run.runKey,
        requestFingerprint: createHash('sha256').update(operationId).digest('hex'),
      }),
    );
    expect(core.stack.dataLifecycle.driveAgentRunDeletion(operationId)).toMatchObject({ status: 'COMPLETED' });
    expect(
      core.stack.db.all(
        'SELECT participant_name, status, attempts FROM dl_lifecycle_participant_results WHERE operation_id = ? ORDER BY participant_order',
        operationId,
      ),
    ).toEqual([
      { participant_name: 'EVOLUTION', status: 'completed', attempts: 0 },
      { participant_name: 'CONTEXT_PACKS', status: 'completed', attempts: 0 },
      { participant_name: 'AGENT_RUNTIME', status: 'completed', attempts: 0 },
    ]);
    expect(core.stack.evolution.summary().signalCount).toBe(0);
    expect(core.stack.agentRuntime.findRun(run.runId)).toBeNull();
    expect(core.stack.sourceEvidence.inspectSource(recorded.sourceId)).not.toBeNull();
  });

  it('clears Evolution signals before physically deleting the feedback Source', async () => {
    const { core, run, connection } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    const recorded = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [run.runId],
        primaryExposureId: null,
        contextHelpfulness: 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: ['IRRELEVANT_CONTEXT'],
        itemJudgments: [],
        note: 'delete with the Source',
        reportedBy: 'USER',
      },
    });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ inserted: 1 });
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(recorded.sourceId);
    if (target === null) throw new Error('feedback Source missing');
    const deleted = core.stack.sourceDeletionCommands.request({
      sourceId: recorded.sourceId,
      expectedSourceGeneration: target.sourceGeneration,
    });
    expect(deleted.completed).toBe(true);
    expect(
      core.stack.db.all(
        'SELECT participant_name, status, attempts FROM dl_lifecycle_participant_results WHERE operation_id = ? ORDER BY participant_order',
        deleted.operationId,
      ),
    ).toEqual([
      { participant_name: 'EVOLUTION', status: 'completed', attempts: 0 },
      { participant_name: 'CONTEXT_PACKS', status: 'completed', attempts: 0 },
      { participant_name: 'SOURCE_CONTENT', status: 'completed', attempts: 0 },
    ]);
    expect(core.stack.evolution.summary().signalCount).toBe(0);
    expect(core.stack.sourceEvidence.inspectSource(recorded.sourceId)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED' },
      spans: [{ quote: '' }],
    });
  });

  it('keeps Source content until more than one bounded Evolution cleanup quantum completes', async () => {
    const { core, run, connection } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    const recorded = core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [run.runId],
        primaryExposureId: null,
        contextHelpfulness: 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [],
        note: 'bounded cleanup',
        reportedBy: 'USER',
      },
    });
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ inserted: 1 });
    core.stack.db.run(
      `WITH RECURSIVE ordinal(value) AS (
         SELECT 1 UNION ALL SELECT value + 1 FROM ordinal WHERE value < 100
       ) INSERT INTO ev_signals (
         programme_id, source_owner, source_id, source_ref, source_version, kind, feedback_id,
         observed_at_ms, received_at_ms, expires_at_ms
       ) SELECT ?, 'SE', ?, 'synthetic-command-' || value, 'synthetic-revision-' || value,
                'TOO_LONG', 'synthetic-feedback-' || value, 1, 1, 9999999999999 FROM ordinal`,
      programmeId,
      recorded.sourceId,
    );
    expect(core.stack.evolution.summary().signalCount).toBe(101);
    const target = core.stack.sourceEvidence.findSourceDeletionTarget(recorded.sourceId);
    if (target === null) throw new Error('feedback Source missing');
    const first = core.stack.sourceDeletionCommands.request({
      sourceId: recorded.sourceId,
      expectedSourceGeneration: target.sourceGeneration,
    });
    expect(first).toMatchObject({ status: 'pending', completed: false });
    expect(core.stack.evolution.summary().signalCount).toBe(1);
    const contentId = core.stack.sourceEvidence.inspectSource(recorded.sourceId)?.latestRevision?.contentId;
    if (contentId === null || contentId === undefined) throw new Error('feedback content removed before Evolution cleanup');
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_content_objects WHERE content_id = ?', contentId)?.count).toBe(1);
    expect(
      core.stack.db.get<{ attempts: number; status: string }>(
        "SELECT attempts, status FROM dl_lifecycle_participant_results WHERE operation_id = ? AND participant_name = 'EVOLUTION'",
        first.operationId,
      ),
    ).toEqual({ attempts: 0, status: 'pending' });
    expect(core.stack.dataLifecycle.driveSourceDeletion(first.operationId)).toMatchObject({ status: 'completed' });
    expect(core.stack.evolution.summary().signalCount).toBe(0);
  });

  it('freezes real Context feedback before proposing and evaluates the independent group after selection', async () => {
    const { core, run, connection } = await fixture(cognitionTransport('WorldClaim'), true);
    const userId = core.stack.userControl.getState().userId;
    const claimText = 'Blue deployment policy';
    const profile = await core.stack.modelProfiles.saveModelProfile({
      role: 'LLM',
      endpointUrl: 'https://models.example.test/v1/chat/completions',
      modelId: 'run-feedback-a21-model',
      credential: { action: 'clear' },
      limits: { kind: 'LLM', inputBudgetTokens: 8_192, outputBudgetTokens: 1_024, timeoutMs: 5_000 },
    });
    await core.stack.modelProfiles.smokeModelProfile({
      role: 'LLM',
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
    });
    const active = await core.stack.modelProfiles.activateModelProfile({
      role: 'LLM',
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
    });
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
    for (const [index, name] of ['alpha', 'bravo', 'cider', 'delta'].entries()) {
      const source = core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        exposureId: null,
        commandId: randomUUID(),
        text: `${claimText} ${name} uses a fixed rollback window.`,
      });
      await drainMaintenance(core);
      const remembered = await core.stack.commandRouter.submitBrowserCommand({
        kind: 'REMEMBER',
        commandText: `Remember synthetic policy ${name}.`,
        callerIdempotencyKey: `p4-context-world-claim-${index}`,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.evidenceSpanId] },
      });
      expect(remembered, JSON.stringify(remembered)).toMatchObject({ finalResult: 'SAVED' });
      if (remembered.cognitionId === null) throw new Error('synthetic cognition missing');
      await drainMaintenance(core);
    }
    const contextGrant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    for (let index = 0; index < 12; index += 1) {
      const nativeTurnId = `p4-context-turn-${index}`;
      const delivery = await core.stack.agentRuntime.requestContextForRun(
        {
          turnId: nativeTurnId,
          nativeTurnId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: 'feedback-installation',
          agentSessionGeneration: 1,
          nativeSessionId: `p4-context-session-${Math.floor(index / 4)}`,
          userId,
          contextPermissionGeneration: contextGrant.generation,
          deletionGenerationObserved: 0,
          taskText: claimText,
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );
      expect(delivery.delivery.outcome, JSON.stringify(delivery.delivery)).toBe('PREPARED');
      if ('transient' in delivery) throw new Error('unexpected Context timeout');
      expect(delivery.content).toContain(claimText);
      const pack = core.stack.db.get<{ pack_id: string }>(
        'SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY created_at_ms DESC LIMIT 1',
        delivery.record.runId,
      );
      if (pack === undefined) throw new Error('real Context Pack missing');
      const irrelevantRevisionId = droppedContextRevision(core, pack.pack_id, 100, 75);
      core.stack.runFeedback.record({
        userId,
        runId: delivery.record.runId,
        commandId: randomUUID(),
        expectedFeedbackRevision: 0,
        feedback: {
          kind: 'TaskOutcomeFeedbackV1',
          feedbackId: randomUUID(),
          runIds: [delivery.record.runId],
          primaryExposureId: delivery.delivery.exposureId,
          contextHelpfulness: 'NOT_HELPFUL',
          taskOutcome: 'PARTIAL',
          reasonCodes: ['TOO_LONG'],
          itemJudgments: [{ packId: pack.pack_id, cognitiveRevisionId: irrelevantRevisionId, judgment: 'PROVIDED_IRRELEVANT' }],
          note: '',
          reportedBy: 'USER',
        },
      });
    }
    expect(core.stack.evolution.scanFeedback(Date.now()).state).toBe('SCANNED');
    expect(core.stack.evolution.summary().signalCount).toBe(12);
    const evaluation = core.stack.db.get<{ evaluation_id: string; state: string; candidate_id: string }>(
      'SELECT evaluation_id, state, candidate_id FROM ev_evaluations',
    );
    expect(evaluation).toMatchObject({ state: 'QUEUED', candidate_id: expect.any(String) });
    const frozen = core.stack.db.all<{ split: string }>(
      'SELECT split FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
      evaluation!.evaluation_id,
    );
    expect(frozen.filter((unit) => unit.split === 'TRAINING')).toHaveLength(8);
    expect(frozen.filter((unit) => unit.split === 'VERIFICATION')).toHaveLength(4);
    const claim = core.stack.evolution.claimDue(Date.now(), 1)[0];
    expect(claim?.workId).toBe(`evaluation:${evaluation!.evaluation_id}`);
    await core.stack.evolution.executeClaim(claim!, new AbortController().signal);
    expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', evaluation!.evaluation_id)).toEqual({
      state: 'AWAITING_JUDGMENT',
    });
    expect(
      core.stack.db.get<{ count: number }>(
        'SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NOT NULL',
        evaluation!.evaluation_id,
      )?.count,
    ).toBe(12);
    const nudge = core.stack.evolution.eligibleNudge(Date.now());
    expect(nudge).toMatchObject({ candidateId: evaluation!.candidate_id, evaluationId: evaluation!.evaluation_id });
    const presentation = { commandId: randomUUID(), candidateId: nudge!.candidateId, promptRevision: nudge!.promptRevision };
    const acknowledged = core.stack.evolution.acknowledgeNudge(presentation);
    expect(core.stack.evolution.acknowledgeNudge(presentation)).toEqual(acknowledged);
    expect(core.stack.evolution.eligibleNudge(Date.now())).toBeNull();
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations WHERE programme_id = ?', programmeId)?.count).toBe(1);
    const nudgeFeedback = {
      kind: 'NudgeFeedbackV1' as const,
      feedbackId: randomUUID(),
      presentationId: acknowledged.presentationId,
      rating: 'USEFUL' as const,
      note: '',
      reportedBy: 'USER' as const,
    };
    const nudgeCommand = { commandId: randomUUID(), expectedFeedbackRevision: 0, feedback: nudgeFeedback };
    const savedNudgeFeedback = core.stack.evolution.recordNudgeFeedback(nudgeCommand);
    expect(core.stack.evolution.recordNudgeFeedback(nudgeCommand)).toEqual(savedNudgeFeedback);
    expect(core.stack.sourceEvidence.readNudgeFeedback(savedNudgeFeedback.sourceRevisionId)).toEqual(nudgeFeedback);
    expect(
      core.stack.db.get<{ feedback_ref: string }>('SELECT feedback_ref FROM ev_nudge_presentations WHERE presentation_id = ?', acknowledged.presentationId)
        ?.feedback_ref,
    ).toBe(savedNudgeFeedback.sourceRevisionId);
    const nudgeSource = core.stack.sourceEvidence.runFeedback.findNudgeFeedback(userId, nudgeFeedback.feedbackId);
    if (nudgeSource === null) throw new Error('typed nudge Source missing');
    const nudgeDeletionTarget = core.stack.sourceEvidence.findSourceDeletionTarget(nudgeSource.record.sourceId);
    if (nudgeDeletionTarget === null) throw new Error('typed nudge deletion target missing');
    expect(
      core.stack.sourceDeletionCommands.request({
        sourceId: nudgeSource.record.sourceId,
        expectedSourceGeneration: nudgeDeletionTarget.sourceGeneration,
      }).completed,
    ).toBe(true);
    expect(
      core.stack.db.get<{ feedback_ref: string | null }>(
        'SELECT feedback_ref FROM ev_nudge_presentations WHERE presentation_id = ?',
        acknowledged.presentationId,
      )?.feedback_ref,
    ).toBeNull();
    const shadowStart = { commandId: randomUUID(), candidateId: evaluation!.candidate_id, expectedBaselineRevision: 0 };
    const shadow = core.stack.evolution.startShadow(shadowStart);
    expect(core.stack.evolution.startShadow(shadowStart)).toEqual(shadow);
    const shadowDelivery = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId: 'p4-shadow-turn',
        nativeTurnId: 'p4-shadow-turn',
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'feedback-installation',
        agentSessionGeneration: 1,
        nativeSessionId: 'p4-shadow-session',
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: claimText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(shadowDelivery.record.policyEvaluationId).toBeNull();
    expect(shadowDelivery.delivery.outcome).toBe('PREPARED');
    if ('transient' in shadowDelivery) throw new Error('unexpected shadow Context timeout');
    expect(core.stack.evolution.overview().shadow).toMatchObject({
      shadowId: shadow.shadowId,
      observedUnitCount: 1,
    });
    const shadowClaim = core.stack.evolution.claimDue(Date.now(), 1)[0];
    expect(shadowClaim?.workId).toBe(`evaluation:${shadow.shadowId}`);
    await core.stack.evolution.executeClaim(shadowClaim!, new AbortController().signal);
    const shadowUnit = core.stack.db.get<{ baseline_result_json: string | null; candidate_result_json: string | null; invalidation_reason: string | null }>(
      'SELECT baseline_result_json, candidate_result_json, invalidation_reason FROM ev_evaluation_units WHERE evaluation_id = ?',
      shadow.shadowId,
    );
    expect(shadowUnit?.invalidation_reason).toBeNull();
    expect(JSON.parse(shadowUnit!.baseline_result_json!) as { content: string }).toMatchObject({ content: shadowDelivery.content });
    expect(shadowUnit?.candidate_result_json).toContain('LIST_ONLY');
    expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)?.state).toBe('AWAITING_JUDGMENT');
    const shadowRevision = core.stack.evolution.overview().shadow?.revision;
    if (shadowRevision === undefined) throw new Error('shadow session revision missing');
    const shadowCancel = { commandId: randomUUID(), shadowId: shadow.shadowId, expectedSessionRevision: shadowRevision };
    expect(core.stack.evolution.cancelShadow(shadowCancel)).toEqual({ cancelled: true });
    expect(core.stack.evolution.cancelShadow(shadowCancel)).toEqual({ cancelled: true });
    expect(core.stack.evolution.overview().shadow).toBeNull();
    expect(core.stack.db.get<{ state: string }>('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadow.shadowId)?.state).toBe('CANCELLED');
    expect(core.stack.evolution.listEvaluations(null, 25, true).map((item) => item.evaluationId)).toEqual([shadow.shadowId]);
    expect(core.stack.evolution.listEvaluations(null, 25).map((item) => item.evaluationId)).toContain(evaluation!.evaluation_id);
    const judgedUnits = core.stack.db.all<{ unit_id: string }>(
      'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
      evaluation!.evaluation_id,
    );
    for (const [index, unit] of judgedUnits.entries()) {
      const evaluationRevision = core.stack.db.get<{ revision: number }>(
        'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
        evaluation!.evaluation_id,
      )?.revision;
      if (evaluationRevision === undefined) throw new Error('evaluation revision missing');
      const input = {
        userId,
        commandId: randomUUID(),
        expectedEvaluationRevision: evaluationRevision,
        expectedJudgmentRevision: 0,
        judgment: {
          kind: 'PairedComparisonJudgmentV1' as const,
          judgmentId: randomUUID(),
          evaluationId: evaluation!.evaluation_id,
          unitId: unit.unit_id,
          validityGeneration: 1,
          choice: 'TIE' as const,
          note: '',
          reportedBy: 'USER' as const,
        },
      };
      const settled = core.stack.evolution.recordPairedJudgment(input);
      expect(settled.evaluationState).toBe(index === 11 ? 'PASS' : 'AWAITING_JUDGMENT');
      expect(core.stack.evolution.recordPairedJudgment(input)).toEqual(settled);
      if (index === 0) {
        const revision = core.stack.db.get<{ revision: number }>(
          'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
          evaluation!.evaluation_id,
        )?.revision;
        if (revision === undefined) throw new Error('evaluation revision missing after judgment');
        const revised = core.stack.evolution.recordPairedJudgment({
          ...input,
          commandId: randomUUID(),
          expectedEvaluationRevision: revision,
          expectedJudgmentRevision: 1,
          judgment: { ...input.judgment, note: 'Reviewed the same comparison.' },
        });
        expect(revised.evaluationState).toBe('AWAITING_JUDGMENT');
        const source = core.stack.sourceEvidence.runFeedback.findPairedJudgment(userId, input.judgment.judgmentId);
        expect(source?.revisionSeq).toBe(2);
        expect(
          core.stack.db.get<{ count: number }>(
            `SELECT COUNT(*) AS count FROM ev_dependencies
           WHERE evaluation_id = ? AND owner = 'SE' AND ref_kind = 'SOURCE' AND ref_id = ?`,
            evaluation!.evaluation_id,
            source!.record.sourceId,
          )?.count,
        ).toBe(1);
      }
    }
    expect(
      core.stack.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'PAIRED_COMPARISON_V1'`)?.count,
    ).toBe(13);
    expect(
      core.stack.db.get<{ state: string; result_json: string }>(
        'SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?',
        evaluation!.evaluation_id,
      ),
    ).toMatchObject({ state: 'PASS', result_json: expect.stringContaining('CONTEXT_RESOURCE_IMPROVED') });
    const expectedEvaluationRevision = core.stack.db.get<{ revision: number }>(
      'SELECT revision FROM ev_evaluations WHERE evaluation_id = ?',
      evaluation!.evaluation_id,
    )?.revision;
    if (expectedEvaluationRevision === undefined) throw new Error('passed evaluation revision missing');
    const approval = {
      commandId: randomUUID(),
      evaluationId: evaluation!.evaluation_id,
      expectedProgrammeRevision: 1,
      expectedEvaluationRevision,
      expectedPolicyRevision: 0,
    };
    const activated = core.stack.evolution.activateContext(approval);
    expect(core.stack.evolution.activateContext(approval)).toEqual(activated);
    expect(
      core.stack.db.get<{ state: string; active_evaluation_id: string; active_approval_id: string }>(
        'SELECT state, active_evaluation_id, active_approval_id FROM ev_policy_state WHERE programme_id = ?',
        programmeId,
      ),
    ).toEqual({ state: 'ACTIVE', active_evaluation_id: evaluation!.evaluation_id, active_approval_id: activated.approvalId });
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM uc_behavior_approvals WHERE command_id = ?', approval.commandId)?.count).toBe(1);
    const next = await core.stack.agentRuntime.requestContextForRun(
      {
        turnId: 'p4-context-learned-turn',
        nativeTurnId: 'p4-context-learned-turn',
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'feedback-installation',
        agentSessionGeneration: 1,
        nativeSessionId: 'p4-context-learned-session',
        userId,
        contextPermissionGeneration: contextGrant.generation,
        deletionGenerationObserved: 0,
        taskText: claimText,
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(next.record).toMatchObject({
      policyCandidateId: activated.candidateId,
      policyEvaluationId: evaluation!.evaluation_id,
    });
    expect(next.delivery.outcome).toBe('PREPARED');
    const firstPolicyState = core.stack.db.get<{ state: string; reason_code: string | null; active_evaluation_id: string | null }>(
      'SELECT state, reason_code, active_evaluation_id FROM ev_policy_state WHERE programme_id = ?',
      programmeId,
    );
    expect(firstPolicyState, JSON.stringify(firstPolicyState)).toMatchObject({ state: 'ACTIVE', active_evaluation_id: evaluation!.evaluation_id });
    expect(core.stack.context.listOnlyByUserChoice()).toBe(true);
    expect(core.stack.evolution.activeContextPolicy(Date.now())?.candidateId).toBe(activated.candidateId);
    await verifyContextEvolutionContinuation({
      core,
      connection,
      userId,
      claimText,
      contextGrant,
      programmeId,
      firstEvaluationId: evaluation!.evaluation_id,
      activatedCandidateId: activated.candidateId,
      droppedContextRevision,
    });
  });

  it('forms a frozen Context cut from actual owner refs without reading held-out bodies', async () => {
    const { core, connection } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    let firstRun: ReturnType<typeof core.stack.agentRuntime.findRun> = null;
    for (let index = 0; index < 12; index += 1) {
      const run = core.stack.agentRuntime.ensureNativeRun({
        turnId: `cut-turn-${index}`,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'feedback-installation',
        agentSessionGeneration: 1,
        nativeSessionId: `cut-session-${Math.floor(index / 4)}`,
        nativeTurnId: `cut-native-turn-${index}`,
      }).record;
      if (index === 0) firstRun = run;
      core.stack.runFeedback.record({
        userId,
        runId: run.runId,
        commandId: randomUUID(),
        expectedFeedbackRevision: 0,
        feedback: {
          kind: 'TaskOutcomeFeedbackV1',
          feedbackId: randomUUID(),
          runIds: [run.runId],
          primaryExposureId: null,
          contextHelpfulness: 'NOT_HELPFUL',
          taskOutcome: 'PARTIAL',
          reasonCodes: ['TOO_LONG'],
          itemJudgments: [],
          note: `private-${index}`,
          reportedBy: 'USER',
        },
      });
    }
    expect(core.stack.evolution.scanFeedback(Date.now())).toMatchObject({ state: 'SCANNED', scanned: 12, inserted: 12 });
    const bodyRead = vi.spyOn(core.stack.sourceEvidence, 'readEvolutionFeedback');
    const cut = core.stack.evolution.contextCutPreview(Date.now());
    expect(cut.state).toBe('READY');
    expect(cut.units).toHaveLength(12);
    expect(new Set(cut.units.map((unit) => unit.groupId)).size).toBe(3);
    expect(cut.units.filter((unit) => unit.split === 'TRAINING')).toHaveLength(8);
    expect(cut.units.filter((unit) => unit.split === 'VERIFICATION')).toHaveLength(4);
    expect(bodyRead).not.toHaveBeenCalled();
    if (firstRun === null) throw new Error('cut fixture lost its first Run');
    core.stack.db.transaction(() =>
      core.stack.dataLifecycle.beginAgentRunDeletion({
        operationId: randomUUID(),
        runId: firstRun.runId,
        runKey: firstRun.runKey,
        requestFingerprint: createHash('sha256').update('cut-delete').digest('hex'),
      }),
    );
    expect(core.stack.evolution.contextCutPreview(Date.now()).state).toBe('INSUFFICIENT');
    core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    expect(core.stack.evolution.contextCutPreview(Date.now()).state).toBe('PERMISSION_REQUIRED');
  });

  it('scans one bounded feedback page through the existing maintenance owner lane', async () => {
    const { core, run, connection } = await fixture();
    const userId = core.stack.userControl.getState().userId;
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    const programmeId = core.stack.evolution.summary().programmeId!;
    core.stack.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
    });
    core.stack.runFeedback.record({
      userId,
      runId: run.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [run.runId],
        primaryExposureId: null,
        contextHelpfulness: 'NOT_HELPFUL',
        taskOutcome: 'PARTIAL',
        reasonCodes: ['TOO_LONG'],
        itemJudgments: [],
        note: 'private',
        reportedBy: 'USER',
      },
    });
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.evolution.summary()).toMatchObject({ signalCount: 1, scanFailures: 0, scanErrorCode: null });
    const firstCursor = core.stack.db.get<{ scan_se_seq: number }>('SELECT scan_se_seq FROM ev_programme')?.scan_se_seq;
    expect(firstCursor).toBeGreaterThan(0);
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 1, mode: 'ARRANGE_ONLY' as const, remoteAttemptBudget: 0 });
    expect(core.stack.evolution.claimDue(Date.now(), 1)).toEqual([]);
  });

  it('stops claiming a repeatedly failed EV scan and keeps programme stop available', async () => {
    const { core } = await fixture();
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claim = core.stack.evolution.claimDue(Date.now() + attempt * 61_000, 1)[0];
      if (claim === undefined) throw new Error('EV scan retry was not claimable');
      core.stack.evolution.failClaim(claim, { errorCode: 'SYNTHETIC_SCAN_FAILURE' });
    }
    expect(core.stack.evolution.summary()).toMatchObject({ scanFailures: 3, scanErrorCode: 'SYNTHETIC_SCAN_FAILURE' });
    expect(core.stack.evolution.claimDue(Date.now() + 1_000_000, 1)).toEqual([]);
    core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 1, mode: 'ARRANGE_ONLY' as const, remoteAttemptBudget: 0 });
    expect(core.stack.evolution.summary()).toMatchObject({ enabled: false, scanFailures: 0 });
  });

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
    expect(core.stack.db.get('SELECT origin_run_id FROM se_user_command_receipts WHERE command_id = ?', input.commandId)).toEqual({ origin_run_id: null });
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
    expect(core.stack.db.get('SELECT origin_run_id FROM se_user_command_receipts WHERE command_id = ?', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')).toEqual({
      origin_run_id: null,
    });
    expect(core.stack.sourceEvidence.evidenceProvenance([revised.evidenceSpanId]).items).toMatchObject([
      { decisionEpisodeKey: 'UNKNOWN_ORIGIN_EPISODE', provenanceGroupKey: null },
    ]);
    expect(core.stack.sourceEvidence.isSourceRevisionAvailable(first.sourceId, first.sourceRevisionId)).toBe(false);
    expect(core.stack.sourceEvidence.isSourceRevisionAvailable(first.sourceId, revised.sourceRevisionId)).toBe(true);
    const headers = core.stack.sourceEvidence.readEvolutionFeedbackHeaders(0, 100);
    expect(headers.map((header) => header.sourceRevisionId)).toEqual([first.sourceRevisionId, revised.sourceRevisionId]);
    expect(headers[1]!.acceptedSeq).toBeGreaterThan(headers[0]!.acceptedSeq);
    expect(JSON.stringify(headers)).not.toContain('Correction after review.');
    expect(core.stack.sourceEvidence.readEvolutionFeedback(input.commandId)?.contextHelpfulness).toBe('NOT_HELPFUL');
    expect(core.stack.sourceEvidence.readEvolutionFeedback('cccccccc-cccc-4ccc-8ccc-cccccccccccc')?.contextHelpfulness).toBe('HARMFUL');
    expect(JSON.stringify(core.stack.sourceEvidence.readEvolutionFeedback('cccccccc-cccc-4ccc-8ccc-cccccccccccc'))).not.toContain('Correction after review.');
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
