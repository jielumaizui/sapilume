import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCognitionForegroundPublisher } from '../../composition/cognition-foreground-publisher-composition.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { Cognition } from '../../modules/cognition/cognition.js';
import { CognitionConfiguration } from '../../modules/cognition/cognition-configuration.js';
import { cognitionModelPermissionScope } from '../../modules/cognition/cognition-model-permission.js';
import type { CognitionInterpretationBatch, CognitionModelPort, CognitionModelRequest } from '../../modules/cognition/cognition-model-port.js';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../../modules/cognition/cognition-model-port.js';
import type { CognitionPolicyPort, CognitionPolicySnapshot } from '../../modules/cognition/cognition-policy-port.js';
import { DISTILLATION_TARGET_INPUT_TOKENS_KEY, DistillationConfiguration } from '../../modules/cognition/distillation-configuration.js';
import { type DataEligibilityRequest, DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { createFixtureBoundedDriver } from '../../test-support/fixture-bounded-driver.js';
import { registerCognitionForegroundPublicationCases } from '../../test-support/cognition-foreground-publication-cases.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { CognitionOrganizationStore } from './cognition-organization-store.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { CognitionWorkshopStore } from './cognition-workshop-store.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const databases: SqliteDatabase[] = [];
const directories: string[] = [];

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  runAllCleanups('global cognition episode fixture cleanup failed', [
    ...databases
      .splice(0)
      .reverse()
      .map((database) => () => database.close()),
    ...directories
      .splice(0)
      .reverse()
      .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]);
});

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function closed(reasonCode: string): CognitionInterpretationBatch {
  return {
    interpretations: [],
    windowContentResult: { kind: 'COVERED_NO_CANDIDATE', reasonCode },
    windowBoundaryReview: {
      decision: 'CLOSE',
      reasonCode,
      openClaimSpanIds: [],
      revisitTrigger: null,
    },
  };
}

function waiting(request: CognitionModelRequest): CognitionInterpretationBatch {
  const openClaim = request.spans.find((span) => span.role === 'USER')?.spanId;
  if (openClaim === undefined) throw new Error('automatic test request has no user span');
  return {
    interpretations: [],
    windowContentResult: {
      kind: 'DEFERRED',
      reasonCode: 'CLAIM_CONTINUES',
      revisitTrigger: 'NEXT_COMPLETE_TURN',
    },
    windowBoundaryReview: {
      decision: 'WAIT_FOR_CONTEXT',
      reasonCode: 'CLAIM_CONTINUES',
      openClaimSpanIds: [openClaim],
      revisitTrigger: 'NEXT_COMPLETE_TURN',
    },
  };
}

function keepOpen(reasonCode: string): CognitionInterpretationBatch {
  return {
    interpretations: [],
    windowContentResult: { kind: 'COVERED_NO_CANDIDATE', reasonCode },
    windowBoundaryReview: {
      decision: 'KEEP_OPEN',
      reasonCode,
      openClaimSpanIds: [],
      revisitTrigger: null,
    },
  };
}

function fileCovered(reasonCode: string): CognitionInterpretationBatch {
  return {
    interpretations: [],
    windowContentResult: { kind: 'COVERED_NO_CANDIDATE', reasonCode },
    windowBoundaryReview: null,
  };
}

function setup(
  respond: (request: CognitionModelRequest, call: number) => CognitionInterpretationBatch,
  policy: CognitionPolicyPort = { snapshot: () => null, frozen: () => null, prepared: () => undefined },
) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-episode-owner-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  const readModels = new ReadModelStore(database);
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, readModels), {
    deletionBarrierFor: () => null,
  });
  const repository = new SqliteCognitionRepository(database, readModels);
  const requests: CognitionModelRequest[] = [];
  const adapter: CognitionModelPort = {
    interpret: async (request) => {
      requests.push(request);
      return { batch: respond(request, requests.length), httpAttempts: 1, repairsUsed: 0 };
    },
  };
  const model = {
    adapter,
    profileId: 'test-profile',
    profileGeneration: 1,
    destinationFingerprint: `sha256:${'d'.repeat(64)}`,
    capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    timeoutMs: 30_000,
  };
  const dataLifecycle = {
    checkEligibility: (request: DataEligibilityRequest) => ({
      eligible: true,
      generation: 1,
      matchedGrants: [
        {
          permissionId: 'grant-1',
          useKind: 'MODEL_PROCESSING' as const,
          userId: request.userId,
          scope: request.scope,
          state: 'granted' as const,
          generation: 1,
          retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      ],
    }),
    deletionBarrierFor: () => null,
  };
  const configurationStore = new SqliteConfigurationRepository(database);
  const dependencies = {
    repository,
    organizationRepository: new CognitionOrganizationStore(database, readModels),
    workshopRepository: new CognitionWorkshopStore(database, repository),
    canonicalDirectSignalCount: () => 0,
    sourceEvidence,
    dataLifecycle,
    modelResolver: async () => model,
    policy,
    configuration: new CognitionConfiguration(configurationStore),
    distillation: new DistillationConfiguration({
      configurationStore,
      activeModelBudgets: () => ({ inputBudgetTokens: 8_192, outputBudgetTokens: 4_096 }),
    }),
    relationCandidates: { relationCandidates: () => [] },
    lexicalReceipts: { recordProjectionWork: () => undefined, recordRetractionBatch: () => undefined, writtenWatermark: () => 0 },
    userId: () => 'user-1',
    judgmentStandardFormation: () => ({ p5Enabled: false, judgmentStandardFormationEnabled: false }),
    evidenceWaitMaxMs: () => 30_000,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
  };
  const cognition = new Cognition(dependencies);
  let acceptance = 0;
  const commit = (turnId: string, eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED', payload: string) => {
    acceptance += 1;
    const accepted = sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: turnId,
        eventKind,
        origin: 'LIVE',
        bridgeRequestId: `request-${acceptance}`,
        agentSessionGeneration: 1,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
        stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? true : null,
        payloadSha256: sha256(payload),
        payload,
        cwdHint: null,
        occurredAtMs: acceptance,
        capturedAtMs: acceptance,
      },
      { maxPendingEvents: 100, maxPendingPayloadBytes: 100_000 },
    );
    const result = sourceEvidence.connectorCapture.capture({
      connectorTurnId: accepted.connectorTurnId,
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: turnId,
      eventKind,
      payload,
      payloadSha256: sha256(payload),
      cwdHint: null,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: acceptance,
      capturedAtMs: acceptance,
      receivedAtMs: acceptance,
    });
    cognition.noteStreamEventCommitted({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
    });
    return result;
  };
  const drain = async (owner = cognition, fixtureWorkItems = 1) => {
    const driver = createFixtureBoundedDriver({ label: 'cognition episode drain', fixtureItemCount: fixtureWorkItems, batchSize: 1 });
    try {
      for (;;) {
        const claim = owner.claimDue(Date.now() + 60_000, 1)[0];
        if (claim === undefined) {
          driver.assertWorkComplete();
          return;
        }
        driver.recordWorkBatch([`${claim.workId}:${requests.length}`]);
        await owner.executeClaim(claim, driver.signal);
      }
    } finally {
      driver.dispose();
    }
  };
  expect(cognitionModelPermissionScope(model).provider).toEqual({ mode: 'EXACT', value: 'test-profile' });
  return { database, repository, sourceEvidence, cognition, dependencies, requests, commit, drain };
}

describe('P2-03A Cognition episode owner', () => {
  it.each([
    ['FILE', 'MODEL', 'ALL'],
    ['FILE', 'PERMISSION', 'ALL'],
    ['STREAM', 'MODEL', 'ALL'],
    ['STREAM', 'PERMISSION', 'ALL'],
    ['FILE', 'MODEL', 'SOURCE_SET'],
    ['FILE', 'PERMISSION', 'SOURCE_SET'],
    ['STREAM', 'MODEL', 'SOURCE_SET'],
    ['STREAM', 'PERMISSION', 'SOURCE_SET'],
  ] as const)(
    'recovers unprocessed %s coverage after new %s readiness in %s scope without reopening the old terminal operation',
    async (kind, blockedBy, scopeKind) => {
      const h = setup((request) => (request.windowBoundaryConstraint === undefined ? fileCovered('COVERED') : closed('COMPLETE')));
      const model = await h.dependencies.modelResolver();
      let modelReady = blockedBy !== 'MODEL',
        permissionReady = blockedBy !== 'PERMISSION';
      let permissionGeneration = 1;
      let sourceIds: string[] = [];
      const configurationStore = new SqliteConfigurationRepository(h.database);
      const owner = new Cognition({
        ...h.dependencies,
        modelResolver: async () => (modelReady ? model : null),
        modelProfileCurrent: (id, generation) => modelReady && id === model.profileId && generation === model.profileGeneration,
        distillation: new DistillationConfiguration({
          configurationStore,
          activeModelBudgets: () => (modelReady ? { inputBudgetTokens: 8192, outputBudgetTokens: 4096 } : null),
        }),
        dataLifecycle: {
          ...h.dependencies.dataLifecycle,
          checkEligibility: (request) => ({
            eligible: permissionReady && (scopeKind === 'ALL' || (request.scope.source.mode === 'EXACT' && sourceIds.includes(request.scope.source.value))),
            generation: permissionGeneration,
            matchedGrants:
              permissionReady && (scopeKind === 'ALL' || (request.scope.source.mode === 'EXACT' && sourceIds.includes(request.scope.source.value)))
                ? h.dependencies.dataLifecycle.checkEligibility(request).matchedGrants.map((grant) => ({
                    ...grant,
                    permissionId: `ready-grant-${permissionGeneration}`,
                    generation: permissionGeneration,
                  }))
                : [],
          }),
        },
      });
      const scopes = () =>
        scopeKind === 'ALL'
          ? [cognitionModelPermissionScope(model)]
          : sourceIds.map((sourceId) => ({ ...cognitionModelPermissionScope(model), source: { mode: 'EXACT' as const, value: sourceId } }));
      owner.attachModelInputSourcePolicy((sourceId) => scopeKind === 'ALL' || sourceIds.includes(sourceId));
      owner.attachReadinessProvider(() =>
        modelReady && permissionReady
          ? {
              profileId: model.profileId,
              profileGeneration: model.profileGeneration,
              destinationFingerprint: model.destinationFingerprint,
              capabilityFingerprint: model.capabilityFingerprint,
              permissionId: `ready-grant-${permissionGeneration}`,
              permissionGeneration,
              permissionScope: scopes()[0]!,
              inputPermissions: scopes().map((permissionScope) => ({
                permissionId: `ready-grant-${permissionGeneration}`,
                permissionGeneration,
                permissionScope,
              })),
              sourceScope: scopeKind === 'ALL' ? { kind: 'ALL_CURRENT_AND_FUTURE' } : { kind: 'SOURCE_SET', sourceIds },
              agentRegistrationIds: ['agent-1'],
            }
          : null,
      );
      if (kind === 'FILE') {
        const imported = await commitFileFixture(h.sourceEvidence, {
          importRequestId: 'readiness-file',
          fileOriginId: 'readiness-file',
          userId: 'user-1',
          mode: 'IMPORT_ONLY',
          displayName: 'ready.txt',
          permissionGeneration: 1,
          originalBytes: Buffer.from('A fact awaiting an authorized model.'),
          target: null,
          receivedAtMs: 1,
        });
        owner.enqueueFileDistillation({ sourceRevisionId: imported.sourceRevisionId });
      } else {
        h.commit('ready-turn', 'USER_PROMPT_SUBMITTED', 'Remember this exact fact.');
        h.commit('ready-turn', 'ASSISTANT_STOP_OBSERVED', 'Understood.');
      }
      sourceIds = h.database.all<{ source_id: string }>('SELECT source_id FROM se_sources').map((source) => source.source_id);
      await h.drain(owner);
      const old = h.database.get<{ operation_id: string; state: string }>(
        "SELECT operation_id,state FROM cg_operations WHERE state IN ('blocked_model_setup','blocked_permission')",
      )!;
      expect(old.state).toBe(blockedBy === 'MODEL' ? 'blocked_model_setup' : 'blocked_permission');
      expect(h.requests).toHaveLength(0);
      const oldHoles = h.database.get('SELECT COUNT(*) AS count FROM cg_coverage_segments WHERE kind = ?', 'HOLE');
      modelReady = true;
      permissionReady = true;
      permissionGeneration = 2;
      for (let event = 0; event < 10; event += 1) owner.noteReadinessChanged();
      await h.drain(owner);
      expect(h.requests).toHaveLength(1);
      expect(h.database.get('SELECT state FROM cg_operations WHERE operation_id = ?', old.operation_id)).toEqual({ state: old.state });
      expect(h.database.get('SELECT COUNT(*) AS count FROM cg_coverage_segments WHERE kind = ?', 'HOLE')).toEqual(oldHoles);
      expect(h.database.get('SELECT COUNT(*) AS count FROM cg_coverage_segments WHERE kind = ?', 'COVERED')).toEqual({ count: 1 });
      expect(h.database.get('SELECT COUNT(*) AS count FROM cg_triggers WHERE readiness_ref_json IS NOT NULL')).toEqual({ count: 1 });
      expect(
        h.database.get<{ prior: string }>(
          "SELECT json_extract(readiness_ref_json,'$.blockedOperationId') AS prior FROM cg_triggers WHERE readiness_ref_json IS NOT NULL",
        )?.prior,
      ).toBe(old.operation_id);
      for (let event = 0; event < 10; event += 1) {
        owner.noteReadinessChanged();
        expect(owner.claimDue(Date.now() + 60000, 1)).toEqual([]);
      }
      expect(h.requests).toHaveLength(1);
      expect(h.database.all('PRAGMA foreign_key_check')).toEqual([]);
    },
  );

  it('pages twenty blocked subjects, resumes after restart, and excludes a deleted final Source without reviving terminal work', async () => {
    const h = setup(() => fileCovered('COVERED'));
    const model = await h.dependencies.modelResolver();
    let ready = false;
    const dependencies = { ...h.dependencies, modelResolver: async () => (ready ? model : null) };
    const provider = () =>
      ready
        ? {
            profileId: model.profileId,
            profileGeneration: model.profileGeneration,
            destinationFingerprint: model.destinationFingerprint,
            capabilityFingerprint: model.capabilityFingerprint,
            permissionId: 'grant-1',
            permissionGeneration: 1,
            permissionScope: cognitionModelPermissionScope(model),
            inputPermissions: [{ permissionId: 'grant-1', permissionGeneration: 1, permissionScope: cognitionModelPermissionScope(model) }],
            sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' as const },
            agentRegistrationIds: [],
          }
        : null;
    const first = new Cognition(dependencies);
    first.attachReadinessProvider(provider);
    for (let index = 0; index < 21; index += 1) {
      const imported = await commitFileFixture(h.sourceEvidence, {
        importRequestId: `paged-${index}`,
        fileOriginId: `paged-${index}`,
        userId: 'user-1',
        mode: 'IMPORT_ONLY',
        displayName: `paged-${index}.txt`,
        permissionGeneration: 1,
        originalBytes: Buffer.from(`An independently imported fact ${index}.`),
        target: null,
        receivedAtMs: 1,
      });
      first.enqueueFileDistillation({ sourceRevisionId: imported.sourceRevisionId });
    }
    await h.drain(first, 21);
    const old = h.database.all<{ operation_id: string }>("SELECT operation_id FROM cg_operations WHERE state = 'blocked_model_setup'");
    expect(old).toHaveLength(21);
    ready = true;
    first.noteReadinessChanged();
    const claim = first.claimDue(Date.now() + 60000, 1)[0]!;
    expect(h.database.get('SELECT COUNT(*) AS count FROM cg_triggers WHERE readiness_ref_json IS NOT NULL')).toEqual({ count: 20 });
    expect(h.repository.readReadinessRecovery()?.complete).toBe(false);
    await first.executeClaim(claim, new AbortController().signal);
    const last = h.database.get<{ source_id: string; source_generation: number }>(
      `SELECT source.source_id,source.source_generation FROM cg_distillation_states AS subject
       JOIN se_source_revisions AS revision ON revision.source_revision_id = subject.source_revision_id
       JOIN se_sources AS source ON source.source_id = revision.source_id ORDER BY subject.subject_key DESC LIMIT 1`,
    )!;
    h.sourceEvidence.markSourceDeletePending(last.source_id, last.source_generation);
    const restarted = new Cognition(dependencies);
    restarted.attachReadinessProvider(provider);
    await h.drain(restarted, 19);
    expect(h.repository.readReadinessRecovery()?.complete).toBe(true);
    expect(h.requests).toHaveLength(20);
    expect(h.database.get('SELECT COUNT(*) AS count FROM cg_triggers WHERE readiness_ref_json IS NOT NULL')).toEqual({ count: 20 });
    expect(h.database.get("SELECT COUNT(*) AS count FROM cg_operations WHERE state = 'blocked_model_setup'")).toEqual({ count: 21 });
    restarted.noteReadinessChanged();
    expect(restarted.claimDue(Date.now() + 60000, 1)).toEqual([]);
    expect(h.database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('previews the frozen interpretation input without writing a CG operation or coverage', async () => {
    const harness = setup(() => closed('NATIVE_TURN_COMPLETE'));
    harness.commit('preview-turn', 'USER_PROMPT_SUBMITTED', 'Remember this exact statement.');
    harness.commit('preview-turn', 'ASSISTANT_STOP_OBSERVED', 'Understood.');
    await harness.drain();
    const operation = harness.database.get<{ operation_id: string }>(
      "SELECT operation_id FROM cg_operations WHERE operation_kind = 'INTERPRETATION' AND state = 'completed' LIMIT 1",
    );
    expect(operation).toBeDefined();
    let sends = 0;
    const attemptSettled = vi.fn();
    const preview = new Cognition({
      ...harness.dependencies,
      modelResolver: async () => ({
        adapter: {
          interpret: async (request, options) => {
            await options.attempt?.beforeSend();
            sends += 1;
            options.attempt?.settle({ state: 'COMPLETED', inputTokens: 12, outputTokens: 4, latencyMs: 2, errorCode: null });
            expect(request.guidanceText).toBe('Prefer the explicit correction.');
            return { batch: closed('NATIVE_TURN_COMPLETE'), httpAttempts: 1, repairsUsed: 0 };
          },
        },
        profileId: 'test-profile',
        profileGeneration: 1,
        destinationFingerprint: `sha256:${'d'.repeat(64)}`,
        capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
        timeoutMs: 30_000,
      }),
    });
    const before = harness.database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes;
    await expect(
      preview.previewInterpretation({
        operationId: operation!.operation_id,
        roundNo: 1,
        maxRetryRounds: null,
        guidanceText: 'Prefer the explicit correction.',
        deadlineMs: Date.now() + 30_000,
        signal: new AbortController().signal,
        canSend: () => false,
        attempt: { beforeSend: () => undefined, settle: attemptSettled },
      }),
    ).rejects.toMatchObject({ code: 'POLICY_INVALIDATED' });
    expect(sends).toBe(0);
    const result = await preview.previewInterpretation({
      operationId: operation!.operation_id,
      roundNo: 1,
      maxRetryRounds: null,
      guidanceText: 'Prefer the explicit correction.',
      deadlineMs: Date.now() + 30_000,
      signal: new AbortController().signal,
      canSend: () => true,
      attempt: { beforeSend: () => undefined, settle: attemptSettled },
    });
    expect(result.state).toBe('READY');
    expect(sends).toBe(1);
    expect(attemptSettled).toHaveBeenCalledOnce();
    const malformed = new Cognition({
      ...harness.dependencies,
      modelResolver: async () => ({
        adapter: {
          interpret: async (_request, options) => {
            await options.attempt?.beforeSend();
            options.attempt?.settle({ state: 'COMPLETED', inputTokens: null, outputTokens: null, latencyMs: 2, errorCode: null });
            return { batch: { interpretations: [] } as never, httpAttempts: 1, repairsUsed: 0 };
          },
        },
        profileId: 'test-profile',
        profileGeneration: 1,
        destinationFingerprint: `sha256:${'d'.repeat(64)}`,
        capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
        timeoutMs: 30_000,
      }),
    });
    await expect(
      malformed.previewInterpretation({
        operationId: operation!.operation_id,
        roundNo: 1,
        maxRetryRounds: null,
        guidanceText: 'Prefer the explicit correction.',
        deadlineMs: Date.now() + 30_000,
        signal: new AbortController().signal,
        canSend: () => true,
        attempt: { beforeSend: () => undefined, settle: attemptSettled },
      }),
    ).rejects.toMatchObject({ code: 'MODEL_OUTPUT_INVALID' });
    expect(harness.database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes).toBe(before);
  });

  it('freezes approved guidance and the stricter retry cap for the next operation', async () => {
    const approved: CognitionPolicySnapshot = {
      candidateId: 'candidate-guidance',
      evaluationId: 'evaluation-guidance',
      validityGeneration: 1,
      payloadDigest: 'a'.repeat(64),
      guidanceText: "Prefer the user's explicit correction when evidence conflicts.",
      guidanceAssetId: 'candidate-guidance',
      maxRetryRounds: 1,
    };
    const harness = setup(() => closed('NATIVE_TURN_COMPLETE'), {
      snapshot: () => approved,
      frozen: () => approved,
      prepared: () => undefined,
    });
    harness.commit('turn-guidance', 'USER_PROMPT_SUBMITTED', 'Remember this correction.');
    harness.commit('turn-guidance', 'ASSISTANT_STOP_OBSERVED', 'Understood.');
    await harness.drain();
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.guidanceText).toBe(approved.guidanceText);
    expect(
      harness.database.get(
        `SELECT policy_candidate_id AS candidateId, policy_evaluation_id AS evaluationId,
              user_max_rounds AS userMaxRounds, effective_max_rounds AS effectiveMaxRounds
       FROM cg_operations WHERE operation_kind = 'INTERPRETATION'`,
      ),
    ).toEqual({ candidateId: approved.candidateId, evaluationId: approved.evaluationId, userMaxRounds: 3, effectiveMaxRounds: 1 });
  });

  it('stops a retry when its frozen policy loses validity', async () => {
    let valid = true;
    const approved: CognitionPolicySnapshot = {
      candidateId: 'candidate-guidance',
      evaluationId: 'evaluation-guidance',
      validityGeneration: 1,
      payloadDigest: 'b'.repeat(64),
      guidanceText: 'Prefer explicit corrections.',
      guidanceAssetId: 'candidate-guidance',
      maxRetryRounds: 3,
    };
    const harness = setup(
      () => {
        valid = false;
        throw new CognitionModelTransientFailure('MODEL_HTTP_TRANSIENT', 'synthetic transient failure', 503, 1);
      },
      {
        snapshot: () => approved,
        frozen: () => (valid ? approved : null),
        prepared: () => undefined,
      },
    );
    harness.commit('turn-invalidated', 'USER_PROMPT_SUBMITTED', 'A fact to remember.');
    harness.commit('turn-invalidated', 'ASSISTANT_STOP_OBSERVED', 'Acknowledged.');
    const states: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const claim = harness.cognition.claimDue(Date.now() + 60_000, 1)[0];
      if (claim === undefined) break;
      states.push(JSON.stringify(harness.repository.getOperation(claim.workId)));
      await harness.cognition.executeClaim(claim, new AbortController().signal);
    }
    expect(harness.cognition.claimDue(Date.now() + 60_000, 1), states.join('\n')).toHaveLength(0);
    expect(harness.requests).toHaveLength(1);
    expect(
      harness.database.get(
        `SELECT operation.state, operation.failure_code AS failureCode
       FROM cg_operations AS operation
       JOIN cg_model_calls AS call ON call.operation_id = operation.operation_id
       WHERE call.status = 'TRANSIENT_FAILURE'`,
      ),
    ).toEqual({ state: 'failed', failureCode: 'POLICY_INVALIDATED' });
  });

  it.each([false, true])('reports unknown stream order without fabricating coverage (existing episode: %s)', async (existingEpisode) => {
    const harness = setup(() => {
      throw new Error('unknown order must not reach the model');
    });
    const prompt = harness.commit('unknown-order-turn', 'USER_PROMPT_SUBMITTED', 'prompt');
    harness.commit('unknown-order-turn', 'ASSISTANT_STOP_OBSERVED', 'reply');
    const state = harness.database.get<{ subject_key: string; processor_version: string }>(
      'SELECT subject_key, processor_version FROM cg_distillation_states',
    )!;
    if (existingEpisode) {
      harness.database.run('UPDATE cg_distillation_states SET contiguous_covered_through_seq = 100 WHERE subject_key = ?', state.subject_key);
      harness.repository.createConversationEpisode({
        episodeId: 'existing-episode',
        subjectKey: state.subject_key,
        startSeq: 50,
        processorVersion: state.processor_version,
        createdAtMs: 1,
      });
    }
    const episodes = harness.database.all('SELECT * FROM cg_conversation_episodes ORDER BY episode_seq');
    const coverage = harness.database.all('SELECT * FROM cg_coverage_segments ORDER BY segment_id');
    const scan = harness.repository.coverageScanProgress(state.subject_key);
    // An unknown legacy acceptance has no command cut frozen by the current owner.
    harness.database.run(
      `UPDATE se_connector_turns SET acceptance_seq = -1, acceptance_order_known = 0, hook_target_cut_json = NULL WHERE source_revision_id = ?`,
      prompt.sourceRevisionId,
    );
    await harness.drain();
    expect(harness.requests).toEqual([]);
    expect(harness.database.all('SELECT * FROM cg_conversation_episodes ORDER BY episode_seq')).toEqual(episodes);
    expect(harness.database.all('SELECT * FROM cg_coverage_segments ORDER BY segment_id')).toEqual(coverage);
    expect(harness.repository.coverageScanProgress(state.subject_key)).toEqual(scan);
    const failed = harness.database.get<{ operation_id: string; state: string; due_at_ms: number | null; claim_token: string | null }>(
      `SELECT operation_id, state, due_at_ms, claim_token FROM cg_operations WHERE failure_code = 'TURN_ACCEPTANCE_ORDER_UNKNOWN'`,
    );
    expect(failed).toMatchObject({ state: 'failed', due_at_ms: null, claim_token: null });
    expect(harness.cognition.inspectOperation(failed!.operation_id)?.operation.terminalReasonCode).toBe('TURN_ACCEPTANCE_ORDER_UNKNOWN');
  });

  it.each([
    ['pre-egress', 3, 'revoked'],
    ['post-model', 4, 'revoked'],
    ['applying', 5, 'revoked'],
    ['pre-egress', 3, 'regranted'],
    ['post-model', 4, 'regranted'],
    ['applying', 5, 'regranted'],
    ['pre-egress', 3, 'unchanged'],
    ['post-model', 4, 'unchanged'],
    ['applying', 5, 'unchanged'],
  ] as const)('rechecks the persisted grant after credential resolution at %s (%s, %s)', async (_stage, resolverCall, change) => {
    const harness = setup((request) => (request.windowBoundaryConstraint === 'MUST_KEEP_OPEN' ? keepOpen('GRANT_FENCE') : closed('GRANT_FENCE')));
    harness.commit('turn-grant', 'USER_PROMPT_SUBMITTED', Array.from({ length: 32 }, (_, index) => `${index} ${'x'.repeat(637)}`).join('\n\n'));
    harness.commit('turn-grant', 'ASSISTANT_STOP_OBSERVED', 'final answer');
    const model = await harness.dependencies.modelResolver();
    const lifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(harness.database, new ReadModelStore(harness.database)));
    const grantInput = {
      useKind: 'MODEL_PROCESSING' as const,
      userId: 'user-1',
      scope: cognitionModelPermissionScope(model),
      retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
    };
    const grant = lifecycle.grantUse(grantInput);
    const started = deferred<void>();
    const settled = deferred<void>();
    let calls = 0;
    const owner = new Cognition({
      ...harness.dependencies,
      dataLifecycle: lifecycle,
      modelResolver: async () => {
        calls += 1;
        if (calls === resolverCall) {
          started.resolve();
          await settled.promise;
        }
        return model;
      },
    });
    const claim = owner.claimDue(Date.now() + 60_000, 1)[0]!;
    const running = owner.executeClaim(claim, new AbortController().signal);
    void running.catch(() => undefined);
    const deadline = setTimeout(() => started.reject(new Error('permission fence was not reached within 5 seconds')), 5_000);
    try {
      await Promise.race([
        started.promise,
        running.then(() => {
          throw new Error('claim completed before the selected permission fence');
        }),
      ]);
      clearTimeout(deadline);
      if (change !== 'unchanged') lifecycle.revokeGrant(grant.permissionId);
      if (change === 'regranted') {
        const nextGrant = lifecycle.grantUse(grantInput);
        expect(nextGrant.permissionId).not.toBe(grant.permissionId);
        expect(nextGrant.generation).toBeGreaterThan(grant.generation);
      }
      settled.resolve();
      await running;
      const operation = harness.repository.getOperation(claim.workId)!;
      if (change === 'unchanged') {
        expect(operation).toMatchObject({ state: 'completed', claimToken: null });
        expect(harness.requests).toHaveLength(1);
      } else {
        expect(operation).toMatchObject({ state: 'failed', claimToken: null, failureCode: 'MODEL_PERMISSION_SNAPSHOT_STALE' });
        expect(harness.requests).toHaveLength(resolverCall === 3 ? 0 : 1);
        expect(harness.repository.successfulModelOutput(claim.workId) !== null).toBe(resolverCall === 5);
        expect(
          harness.database.get<{ count: number }>(
            'SELECT COUNT(*) AS count FROM cg_coverage_segments WHERE operation_id = ? AND kind = ?',
            claim.workId,
            'COVERED',
          ),
        ).toEqual({ count: 0 });
      }
    } finally {
      clearTimeout(deadline);
      settled.resolve();
      await running;
    }
  });

  it.each(['NOT_FOUND', 'AMBIGUOUS', 'UNIQUE'] as const)('preserves the new explicit claimant when the old quote resolver returns %s', async (outcome) => {
    const harness = setup(() => {
      throw new Error('quote-only claim recovery must not call a model');
    });
    const quote = 'The isolated orchard has exactly three trees.';
    harness.commit('turn-quote', 'USER_PROMPT_SUBMITTED', 'Describe the orchard.');
    harness.commit('turn-quote', 'ASSISTANT_STOP_OBSERVED', quote);
    const span =
      harness.sourceEvidence.connectorCapture.nativeTurnEvidence({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-quote',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
      })[0] ?? null;
    if (span === null) throw new Error('quote fixture has no eligible span');
    const command = harness.cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: 'Remember the orchard count.',
      callerIdempotencyKey: 'quote-claim-recovery',
      agentRegistrationId: null,
      targetHint: { kind: 'EXACT_QUOTE', quote },
    });
    const started = deferred<void>();
    const settle = deferred<void>();
    const resolver = vi
      .spyOn(harness.sourceEvidence, 'resolveExactQuote')
      .mockResolvedValue({ outcome: 'AMBIGUOUS' })
      .mockImplementationOnce(async () => {
        started.resolve();
        await settle.promise;
        return outcome === 'UNIQUE' ? { outcome, span } : { outcome };
      });
    const first = harness.cognition.claimDue(Date.now(), 1)[0]!;
    expect(first.workId).toBe(command.operationId);
    const running = harness.cognition.executeClaim(first, new AbortController().signal);
    void running.catch(() => undefined);
    const deadline = setTimeout(() => started.reject(new Error('quote resolution did not start within 5 seconds')), 5_000);
    try {
      await Promise.race([
        started.promise,
        running.then(() => {
          throw new Error('claim finished before quote resolution');
        }),
      ]);
      clearTimeout(deadline);
      const held = harness.repository.getOperation(first.workId)!;
      expect(harness.cognition.recoverExpiredClaims(held.leaseUntilMs!)).toBe(1);
      const second = harness.cognition.claimDue(held.leaseUntilMs!, 1)[0]!;
      expect(second.workId).toBe(command.operationId);
      expect(second.claimToken).not.toBe(first.claimToken);
      const tables = harness.database.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'cg_*' ORDER BY name");
      const snapshot = () =>
        tables.map(({ name }) => ({
          name,
          rows: harness.database
            .all(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
            .map((row) => JSON.stringify(row))
            .sort(),
        }));
      const before = snapshot();
      settle.resolve();
      await running;
      expect(snapshot()).toEqual(before);
      await harness.cognition.executeClaim(second, new AbortController().signal);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(harness.repository.getOperation(command.operationId)).toMatchObject({ state: 'needs_target', claimToken: null });
      expect(harness.repository.findCommandByOperationId(command.operationId)).toMatchObject({
        finalResult: 'NEEDS_TARGET',
        finalDetailCode: 'TARGET_QUOTE_AMBIGUOUS',
      });
      expect(harness.requests).toHaveLength(0);
    } finally {
      clearTimeout(deadline);
      settle.resolve();
      try {
        await running;
      } finally {
        resolver.mockRestore();
      }
    }
  });

  it.each(['success', 'transient', 'permanent', 'aborted'] as const)(
    'ignores the old automatic claimant after lease recovery when its model returns %s',
    async (outcome) => {
      const batchFor = (request: CognitionModelRequest) =>
        request.windowBoundaryConstraint === 'MUST_KEEP_OPEN' ? keepOpen('CLAIM_RECOVERY') : closed('CLAIM_RECOVERY');
      const harness = setup(batchFor);
      harness.commit('turn-claim', 'USER_PROMPT_SUBMITTED', Array.from({ length: 32 }, (_, index) => `${index} ${'x'.repeat(637)}`).join('\n\n'));
      harness.commit('turn-claim', 'ASSISTANT_STOP_OBSERVED', 'final answer');
      const model = await harness.dependencies.modelResolver();
      const started = deferred<void>();
      const settle = deferred<void>();
      const interpret = vi.spyOn(model.adapter, 'interpret').mockImplementationOnce(async (request) => {
        started.resolve();
        await settle.promise;
        if (outcome === 'transient') throw new CognitionModelTransientFailure('MODEL_NETWORK_TRANSIENT', 'controlled stale failure');
        if (outcome === 'permanent') throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'controlled stale failure');
        if (outcome === 'aborted') throw new CognitionModelCallAborted();
        return { batch: batchFor(request), httpAttempts: 1, repairsUsed: 0 };
      });
      const first = harness.cognition.claimDue(Date.now() + 60_000, 1)[0]!;
      const running = harness.cognition.executeClaim(first, new AbortController().signal);
      void running.catch(() => undefined);
      const deadline = setTimeout(() => started.reject(new Error('model entry was not reached within 5 seconds')), 5_000);
      try {
        await Promise.race([
          started.promise,
          running.then(() => {
            throw new Error('claim finished without model entry');
          }),
        ]);
        clearTimeout(deadline);
        const held = harness.repository.getOperation(first.workId)!;
        expect(held.leaseUntilMs).not.toBeNull();
        expect(harness.cognition.recoverExpiredClaims(held.leaseUntilMs!)).toBe(1);
        const second = harness.cognition.claimDue(held.leaseUntilMs!, 1)[0]!;
        expect(second.workId).toBe(first.workId);
        expect(second.claimToken).not.toBe(first.claimToken);
        const tables = harness.database.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'cg_*' ORDER BY name");
        const snapshot = () =>
          tables.map(({ name }) => ({
            name,
            rows: harness.database
              .all(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
              .map((row) => JSON.stringify(row))
              .sort(),
          }));
        const before = snapshot();
        settle.resolve();
        await running;
        expect(snapshot()).toEqual(before);
        await harness.cognition.executeClaim(second, new AbortController().signal);
        expect(interpret).toHaveBeenCalledTimes(2);
        expect(harness.repository.getOperation(second.workId)).toMatchObject({ state: 'completed', claimToken: null });
      } finally {
        clearTimeout(deadline);
        settle.resolve();
        try {
          await running;
        } finally {
          interpret.mockRestore();
        }
      }
    },
  );

  registerCognitionForegroundPublicationCases(() => setup(() => closed('UNUSED')));

  it('isolates an invalid group-admission request while durably queuing its valid neighbor', async () => {
    const harness = setup(() => closed('UNUSED'));
    const publisher = createCognitionForegroundPublisher(harness.cognition, harness.database, 'win32');
    const [invalid, valid] = await Promise.allSettled([
      publisher.admit({ kind: 'DISTILL' } as never),
      publisher.admit({
        kind: 'DISTILL',
        channel: 'BROWSER',
        commandText: 'distill the selected evidence',
        callerIdempotencyKey: 'batch-valid',
        agentRegistrationId: null,
        targetHint: null,
      }),
    ]);

    expect(invalid).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
    expect(valid).toMatchObject({ status: 'fulfilled', value: { replayed: false } });
    if (valid.status !== 'fulfilled') throw new Error('valid group-admission request was rejected');
    expect(harness.repository.getOperation(valid.value.operationId)).toMatchObject({
      state: 'received',
      claimToken: null,
    });
  });

  it('rolls back the whole admission group when a durable write fails', async () => {
    const harness = setup(() => closed('UNUSED'));
    const publisher = createCognitionForegroundPublisher(harness.cognition, harness.database, 'win32');
    const insert = harness.repository.insertExplicitCommand.bind(harness.repository);
    let calls = 0;
    const spy = vi.spyOn(harness.repository, 'insertExplicitCommand').mockImplementation((command) => {
      calls += 1;
      if (calls === 2) throw new Error('SYNTHETIC_DURABLE_WRITE_FAILURE');
      insert(command);
    });
    const request = (callerIdempotencyKey: string) => ({
      kind: 'DISTILL' as const,
      channel: 'BROWSER' as const,
      commandText: 'distill the selected evidence',
      callerIdempotencyKey,
      agentRegistrationId: null,
      targetHint: null,
    });

    try {
      const results = await Promise.allSettled([publisher.admit(request('batch-rollback-1')), publisher.admit(request('batch-rollback-2'))]);
      expect(results).toEqual([
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: 'SYNTHETIC_DURABLE_WRITE_FAILURE' }) }),
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: 'SYNTHETIC_DURABLE_WRITE_FAILURE' }) }),
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(harness.repository.findCommandByIdempotency('BROWSER', 'batch-rollback-1')).toBeNull();
    expect(harness.repository.findCommandByIdempotency('BROWSER', 'batch-rollback-2')).toBeNull();
  });

  it('records an honest file-window result without inventing a conversation boundary', async () => {
    const harness = setup((request) =>
      request.windowBoundaryConstraint === undefined ? fileCovered('FILE_HAS_NO_DURABLE_CANDIDATE') : closed('CONVERSATION_COMPLETE'),
    );
    const imported = await commitFileFixture(harness.sourceEvidence, {
      importRequestId: 'file-import-1',
      fileOriginId: 'file-origin-1',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'notes.txt',
      permissionGeneration: 1,
      originalBytes: Buffer.from('temporary file detail'),
      target: null,
      receivedAtMs: 1,
    });
    harness.cognition.enqueueFileDistillation({ sourceRevisionId: imported.sourceRevisionId });
    await harness.drain();
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.windowBoundaryConstraint).toBeUndefined();
    expect(
      harness.database.get(
        `SELECT contract_version AS contractVersion, episode_id AS episodeId,
              boundary_review_json AS boundary,
              json_extract(window_result_json, '$.kind') AS result
       FROM cg_coverage_segments WHERE contract_version = 'P2_FILE_V1'`,
      ),
    ).toEqual({
      contractVersion: 'P2_FILE_V1',
      episodeId: null,
      boundary: null,
      result: 'COVERED_NO_CANDIDATE',
    });
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_conversation_episodes`)?.count).toBe(0);
  });

  it.each([9_000, 20_000])('records model latency from the monotonic clock when wall time becomes %i', async (completedAtMs) => {
    let modelSettled = false;
    const harness = setup(() => {
      modelSettled = true;
      return fileCovered('FILE_HAS_NO_DURABLE_CANDIDATE');
    });
    const imported = await commitFileFixture(harness.sourceEvidence, {
      importRequestId: `monotonic-file-import-${completedAtMs}`,
      fileOriginId: `monotonic-file-origin-${completedAtMs}`,
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'notes.txt',
      permissionGeneration: 1,
      originalBytes: Buffer.from('monotonic model latency'),
      target: null,
      receivedAtMs: 1,
    });
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => (modelSettled ? completedAtMs : 10_000));
    const monotonicClock = vi.spyOn(performance, 'now').mockImplementation(() => (modelSettled ? 150 : 100));

    try {
      harness.cognition.enqueueFileDistillation({ sourceRevisionId: imported.sourceRevisionId });
      await harness.drain();
      expect(harness.database.get<{ latencyMs: number }>(`SELECT latency_ms AS latencyMs FROM cg_model_calls WHERE status = 'SUCCEEDED'`)).toEqual({
        latencyMs: 50,
      });
    } finally {
      monotonicClock.mockRestore();
      wallClock.mockRestore();
    }
  });

  it('resumes a paragraph-split revision from immutable scan progress after restart', async () => {
    const harness = setup((request) =>
      request.windowBoundaryConstraint === 'MUST_KEEP_OPEN' ? keepOpen('PARTIAL_NATIVE_TURN') : closed('NATIVE_TURN_COMPLETE'),
    );
    const largePrompt = Array.from({ length: 32 }, (_, index) => `${index.toString().padStart(2, '0')} ${'x'.repeat(637)}`).join('\n\n');
    harness.commit('turn-1', 'USER_PROMPT_SUBMITTED', largePrompt);
    harness.commit('turn-1', 'ASSISTANT_STOP_OBSERVED', 'final answer');

    const first = harness.cognition.claimDue(Date.now() + 60_000, 1)[0];
    expect(first).toBeDefined();
    await harness.cognition.executeClaim(first!, new AbortController().signal);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]?.windowBoundaryConstraint).toBe('MUST_KEEP_OPEN');
    const partial = harness.database.get<{
      scan: number;
      ordinal: number;
      cursor: number;
      stateOrdinal: number;
    }>(
      `SELECT segment.scan_through_seq AS scan,
              segment.partial_through_ordinal AS ordinal,
              state.contiguous_covered_through_seq AS cursor,
              state.partial_covered_through_ordinal AS stateOrdinal
       FROM cg_coverage_segments AS segment
       JOIN cg_distillation_states AS state USING (subject_key)
       WHERE segment.contract_version = 'P2_EPISODE_V1'`,
    );
    expect(partial?.scan).toBe(0);
    expect(partial?.cursor).toBe(0);
    expect(partial?.ordinal).toBe(32);
    expect(partial?.stateOrdinal).toBe(partial?.ordinal);
    expect(harness.database.get(`SELECT status FROM cg_conversation_episodes`)).toEqual({ status: 'OPEN' });

    const restarted = new Cognition(harness.dependencies);
    await harness.drain(restarted);
    expect(harness.requests.length).toBeGreaterThan(1);
    expect(
      harness.database.get(
        `SELECT contiguous_covered_through_seq AS cursor,
              partial_covered_through_ordinal AS partial
       FROM cg_distillation_states`,
      ),
    ).toEqual({ cursor: 2, partial: 0 });
    expect(harness.database.get(`SELECT status, end_seq AS endSeq FROM cg_conversation_episodes`)).toEqual({
      status: 'CLOSED',
      endSeq: 2,
    });
  });

  it('records a prompt-only tail without model I/O and resolves it after its native Stop', async () => {
    const harness = setup(() => closed('NATIVE_TURN_COMPLETE'));
    const prompt = harness.commit('turn-1', 'USER_PROMPT_SUBMITTED', Array.from({ length: 20 }, (_, index) => `paragraph ${index}`).join('\n\n'));
    await harness.drain();
    expect(harness.requests).toHaveLength(0);
    expect(
      harness.database.get(
        `SELECT contiguous_covered_through_seq AS cursor, open_tail_revision_id AS tail
       FROM cg_distillation_states`,
      ),
    ).toEqual({ cursor: 0, tail: prompt.sourceRevisionId });
    expect(
      harness.database.get(
        `SELECT kind, gap_code AS gap, revisit_trigger AS revisit
       FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'`,
      ),
    ).toEqual({ kind: 'OPEN_TAIL', gap: 'OPEN_TAIL', revisit: 'NEXT_COMPLETE_TURN' });
    expect(
      harness.database.get(
        `SELECT json_array_length(evidence_span_refs_json) AS evidenceRefs,
              json_array_length(json_extract(boundary_review_json, '$.openClaimSpanIds')) AS openClaims
       FROM cg_coverage_segments WHERE kind = 'OPEN_TAIL'`,
      ),
    ).toEqual({ evidenceRefs: 1, openClaims: 1 });

    harness.commit('turn-1', 'ASSISTANT_STOP_OBSERVED', 'answer one');
    await harness.drain();
    expect(harness.requests).toHaveLength(1);
    expect(
      harness.database.get(
        `SELECT contiguous_covered_through_seq AS cursor, open_tail_revision_id AS tail
       FROM cg_distillation_states`,
      ),
    ).toEqual({ cursor: 2, tail: null });
    expect(
      harness.database.all(
        `SELECT kind, start_seq AS startSeq, end_seq AS endSeq
       FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'
       ORDER BY created_at_ms, kind`,
      ),
    ).toEqual([
      { kind: 'OPEN_TAIL', startSeq: 1, endSeq: 1 },
      { kind: 'COVERED', startSeq: 1, endSeq: 2 },
    ]);
  });

  it('waits at an interleaved open tail and advances contiguously after restart when that turn closes', async () => {
    const harness = setup(() => closed('INTERLEAVED_TURNS_COMPLETE'));
    harness.commit('turn-a', 'USER_PROMPT_SUBMITTED', 'question a');
    harness.commit('turn-b', 'USER_PROMPT_SUBMITTED', 'question b');
    harness.commit('turn-a', 'ASSISTANT_STOP_OBSERVED', 'answer a');
    await harness.drain();

    expect(harness.requests).toHaveLength(0);
    expect(harness.database.get(`SELECT contiguous_covered_through_seq AS cursor FROM cg_distillation_states`)).toEqual({ cursor: 0 });
    expect(harness.database.get(`SELECT start_seq AS startSeq, end_seq AS endSeq FROM cg_coverage_segments WHERE kind = 'OPEN_TAIL'`)).toEqual({
      startSeq: 2,
      endSeq: 2,
    });

    harness.commit('turn-b', 'ASSISTANT_STOP_OBSERVED', 'answer b');
    await harness.drain(new Cognition(harness.dependencies));
    expect(harness.requests).toHaveLength(1);
    expect(harness.database.get(`SELECT contiguous_covered_through_seq AS cursor FROM cg_distillation_states`)).toEqual({ cursor: 4 });
  });

  it('covers a complete stream with zero candidates and survives restart/replay without a model recall', async () => {
    const harness = setup(() => closed('NO_DURABLE_CANDIDATE'));
    harness.commit('turn-1', 'USER_PROMPT_SUBMITTED', 'question one');
    harness.commit('turn-1', 'ASSISTANT_STOP_OBSERVED', 'answer one');
    harness.commit('turn-2', 'USER_PROMPT_SUBMITTED', 'question two');
    harness.commit('turn-2', 'ASSISTANT_STOP_OBSERVED', 'answer two');
    await harness.drain();

    expect(harness.requests).toHaveLength(1);
    expect(
      harness.database.get(
        `SELECT contiguous_covered_through_seq AS cursor, partial_covered_through_ordinal AS partial
       FROM cg_distillation_states`,
      ),
    ).toEqual({ cursor: 4, partial: 0 });
    expect(
      harness.database.get(
        `SELECT status, start_seq AS startSeq, end_seq AS endSeq,
              boundary_reason_code AS reason FROM cg_conversation_episodes`,
      ),
    ).toEqual({ status: 'CLOSED', startSeq: 1, endSeq: 4, reason: 'NO_DURABLE_CANDIDATE' });
    expect(
      harness.database.get(
        `SELECT kind, window_status AS status, scan_through_seq AS scan,
              json_extract(window_result_json, '$.kind') AS result
       FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'`,
      ),
    ).toEqual({ kind: 'COVERED', status: 'COVERED', scan: 4, result: 'COVERED_NO_CANDIDATE' });
    const operationId = harness.database.get<{ operation_id: string }>(
      `SELECT operation_id FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'`,
    )!.operation_id;
    const detail = harness.cognition.inspectOperation(operationId, { limit: 10 });
    expect(new Set(detail?.artifacts.map((artifact) => artifact.kind))).toEqual(new Set(['EPISODE', 'MODEL_CALL', 'COVERAGE_WINDOW']));
    expect(detail?.artifacts.find((artifact) => artifact.kind === 'COVERAGE_WINDOW')).toMatchObject({
      kind: 'COVERAGE_WINDOW',
      windowKind: 'COVERED',
      scanThroughSeq: 4,
      resultKind: 'COVERED_NO_CANDIDATE',
      boundaryDecision: 'CLOSE',
    });
    const pagedKinds: string[] = [];
    let cursor: string | null = null;
    do {
      const page = harness.cognition.inspectOperation(operationId, { cursor, limit: 1 });
      expect(page).not.toBeNull();
      pagedKinds.push(...page!.artifacts.map((artifact) => artifact.kind));
      cursor = page!.nextCursor;
    } while (cursor !== null);
    expect(pagedKinds).toHaveLength(3);
    expect(new Set(pagedKinds)).toEqual(new Set(['EPISODE', 'MODEL_CALL', 'COVERAGE_WINDOW']));

    const restarted = new Cognition(harness.dependencies);
    restarted.noteStreamEventCommitted({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
    });
    await harness.drain(restarted);
    expect(harness.requests).toHaveLength(1);
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'`)?.count).toBe(
      1,
    );
    const correction = '更正：nebula-7 不要在 2026-09-17 前发布；相关并不代表因果。';
    const rare = harness.commit('turn-rare', 'USER_PROMPT_SUBMITTED', correction);
    harness.commit('turn-rare', 'ASSISTANT_STOP_OBSERVED', '已保留原条件与否定。');
    await harness.drain(restarted);
    expect(harness.requests).toHaveLength(2);
    expect(harness.requests[1]!.spans).toEqual(
      expect.arrayContaining([expect.objectContaining({ sourceRevisionId: rare.sourceRevisionId, role: 'USER', bodyText: correction })]),
    );
    expect(new Set(harness.requests[1]!.spans.map((span) => span.spanId)).size).toBe(harness.requests[1]!.spans.length);
    const lastOperation = harness.repository.getOperation(harness.requests[1]!.requestId.split(':')[0]!)!;
    expect(lastOperation.contextSpanRefs.map((ref) => ref.sourceRevisionId)).not.toContain(rare.sourceRevisionId);
    expect(harness.database.get('SELECT contiguous_covered_through_seq AS cursor FROM cg_distillation_states')).toEqual({ cursor: 6 });
  });

  it('retains an open claim and reprocesses the exact range when the next complete turn arrives', async () => {
    const harness = setup((request, call) => (call === 1 ? waiting(request) : closed('CLAIM_RESOLVED')));
    harness.commit('turn-1', 'USER_PROMPT_SUBMITTED', 'question one');
    harness.commit('turn-1', 'ASSISTANT_STOP_OBSERVED', 'answer one');
    await harness.drain();
    expect(
      harness.database.get(
        `SELECT contiguous_covered_through_seq AS cursor, open_tail_revision_id AS tail
       FROM cg_distillation_states`,
      ),
    ).toMatchObject({ cursor: 0 });
    expect(
      harness.database.get(
        `SELECT kind, window_status AS status, revisit_trigger AS revisit
       FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'`,
      ),
    ).toEqual({ kind: 'OPEN_TAIL', status: 'WAITING_FOR_CONTEXT', revisit: 'NEXT_COMPLETE_TURN' });

    harness.commit('turn-2', 'USER_PROMPT_SUBMITTED', 'question two');
    harness.commit('turn-2', 'ASSISTANT_STOP_OBSERVED', 'answer two');
    await harness.drain();
    expect(harness.requests).toHaveLength(2);
    expect(harness.database.get(`SELECT contiguous_covered_through_seq AS cursor FROM cg_distillation_states`)).toEqual({ cursor: 4 });
    expect(
      harness.database.all(
        `SELECT kind, start_seq AS startSeq, end_seq AS endSeq
       FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'
       ORDER BY created_at_ms, kind`,
      ),
    ).toEqual([
      { kind: 'OPEN_TAIL', startSeq: 1, endSeq: 2 },
      { kind: 'COVERED', startSeq: 1, endSeq: 4 },
    ]);
  });

  it('records one failed native turn as a hole and continues an already-present later range', async () => {
    const harness = setup((_request, call) => {
      if (call === 1) {
        throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'synthetic permanent failure', null, 1);
      }
      return closed('LATER_TURN_COMPLETE');
    });
    harness.dependencies.distillation.configure(DISTILLATION_TARGET_INPUT_TOKENS_KEY, 512, 0);
    harness.commit('turn-1', 'USER_PROMPT_SUBMITTED', 'a'.repeat(1_200));
    harness.commit('turn-1', 'ASSISTANT_STOP_OBSERVED', 'first answer');
    harness.commit('turn-2', 'USER_PROMPT_SUBMITTED', 'b'.repeat(1_200));
    harness.commit('turn-2', 'ASSISTANT_STOP_OBSERVED', 'second answer');

    await harness.drain(undefined, 2);

    expect(harness.requests).toHaveLength(2);
    expect(
      harness.database.all(
        `SELECT kind, start_seq AS startSeq, end_seq AS endSeq, scan_through_seq AS scan,
              gap_code AS gap
       FROM cg_coverage_segments WHERE contract_version = 'P2_EPISODE_V1'
       ORDER BY start_seq`,
      ),
    ).toEqual([
      { kind: 'HOLE', startSeq: 1, endSeq: 2, scan: 2, gap: 'MODEL_FAILED' },
      { kind: 'COVERED', startSeq: 3, endSeq: 4, scan: 4, gap: null },
    ]);
    expect(
      harness.repository.coverageScanProgress(harness.database.get<{ subject_key: string }>(`SELECT subject_key FROM cg_distillation_states`)!.subject_key),
    ).toEqual({ scanThroughSeq: 4, partialThroughOrdinal: 0 });
    expect(harness.database.get(`SELECT contiguous_covered_through_seq AS cursor FROM cg_distillation_states`)).toEqual({ cursor: 0 });
  });
});
