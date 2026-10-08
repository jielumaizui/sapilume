import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { Cognition } from '../../modules/cognition/cognition.js';
import { CognitionConfiguration } from '../../modules/cognition/cognition-configuration.js';
import { COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE, COGNITION_CONSOLIDATION_MAX_HEADS } from '../../modules/cognition/cognition-consolidation-contract.js';
import { scheduleConsolidationCuts } from '../../modules/cognition/cognition-consolidation-worker.js';
import type { CognitionDependencies } from '../../modules/cognition/cognition-dependencies.js';
import type { CognitionInterpretationBatch, CognitionModelPort, CognitionModelRequest } from '../../modules/cognition/cognition-model-port.js';
import { CognitionModelTransientFailure } from '../../modules/cognition/cognition-model-port.js';
import { digestOfStatement } from '../../modules/cognition/cognition-orchestration-internals.js';
import { DistillationConfiguration } from '../../modules/cognition/distillation-configuration.js';
import type { DataEligibilityRequest } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import { CognitionWorkshopReadModel } from '../../support/read-models/cognition-workshop-read-model.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { broadApplicability } from '../../test-support/global-cognition-test-support.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { CognitionOrganizationStore } from './cognition-organization-store.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { CognitionWorkshopStore } from './cognition-workshop-store.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { openDatabase, type SqliteDatabase, type SqliteValue } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const databases: SqliteDatabase[] = [];
const directories: string[] = [];

afterEach(() => {
  runAllCleanups('global cognition consolidation fixture cleanup failed', [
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

const noChange = (): CognitionInterpretationBatch => ({
  interpretations: [],
  consolidationJudgment: { decision: 'NO_CHANGE', reasonCode: 'HEADS_ALREADY_COHERENT' },
});

function proposal(request: CognitionModelRequest, count = 1): CognitionInterpretationBatch {
  const interpretation = (index: number): CognitionInterpretationBatch['interpretations'][number] => ({
    statement: `Consolidated durable claim ${index}`,
    type: 'WorldClaim' as const,
    targetSpanIds: request.spans.map((span) => span.spanId),
    sourceRevisionIds: request.spans.map((span) => span.sourceRevisionId),
    applicability: broadApplicability,
    allowedInfluence: ['RETRIEVAL', 'REASONING'],
    temporalValidity: { kind: 'STANDING' as const },
    assertionStatus: 'SOURCE_ASSERTED_UNVERIFIED' as const,
    confidence: 0.95,
    rationaleSummary: 'bounded evidence supports one durable synthesis',
    relations: [],
  });
  return {
    interpretations: Array.from({ length: count }, (_, index) => interpretation(index + 1)),
    consolidationJudgment: { decision: 'PROPOSE', reasonCode: 'DURABLE_SYNTHESIS_FOUND' },
  };
}

function mergeProposal(request: CognitionModelRequest): CognitionInterpretationBatch {
  const batch = proposal(request);
  return {
    ...batch,
    interpretations: batch.interpretations.map((interpretation) => ({
      ...interpretation,
      relations: request.candidateRevisions.map((candidate) => ({
        revisionId: candidate.revisionId,
        kind: 'SAME' as const,
        confidence: 0.99,
        explanation: 'The frozen heads describe one durable fact.',
      })),
    })),
  };
}

function multiRelationProposal(request: CognitionModelRequest): CognitionInterpretationBatch {
  const batch = proposal(request);
  return {
    ...batch,
    interpretations: batch.interpretations.map((interpretation) => ({
      ...interpretation,
      relations: request.candidateRevisions.map((candidate, index) => ({
        revisionId: candidate.revisionId,
        kind: index === 0 ? ('SUPPORTS' as const) : ('CONTRADICTS' as const),
        confidence: 0.9,
        explanation: 'Bounded semantic relation.',
      })),
    })),
  };
}

async function setup(respond: (request: CognitionModelRequest, call: number) => CognitionInterpretationBatch = noChange) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-consolidation-owner-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  for (const id of ['agent-a', 'agent-b']) {
    database.run(`INSERT INTO uc_agent_registrations VALUES (?, 'codex', ?, 1, 1)`, id, id);
  }
  const readModels = new ReadModelStore(database);
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, readModels), {
    deletionBarrierFor: () => null,
  });
  const files = await Promise.all(
    ['alpha durable fact', 'beta durable fact'].map((text, index) =>
      commitFileFixture(sourceEvidence, {
        importRequestId: `import-${index}`,
        fileOriginId: `origin-${index}`,
        userId: 'user-1',
        mode: 'IMPORT_ONLY',
        displayName: `fact-${index}.txt`,
        permissionGeneration: 1,
        originalBytes: Buffer.from(text),
        target: null,
        receivedAtMs: index + 1,
      }),
    ),
  );
  const repository = new SqliteCognitionRepository(database, readModels);
  const workshopRepository = new CognitionWorkshopStore(database, repository);
  repository.insertTrigger({
    triggerId: 'seed-trigger',
    kind: 'AUTOMATIC_WINDOW',
    sourceRevisionId: files[0]!.sourceRevisionId,
    observedDeletionGeneration: 0,
    processorVersion: 'seed-v1',
    priority: 1,
    createdAtMs: 3,
    requestIdFingerprint: null,
    subjectKey: 'subject-1',
  });
  repository.insertOperation({
    operationId: 'seed-operation',
    operationKind: 'INTERPRETATION',
    triggerId: 'seed-trigger',
    state: 'completed',
    inputDigest: 'seed',
    permissionSnapshot: null,
    interpretationRounds: 1,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: null,
    claimedAtMs: null,
    leaseUntilMs: null,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: 3,
    updatedAtMs: 3,
    terminalAtMs: 3,
  });
  repository.insertModelCall({
    modelCallId: 'seed-call',
    operationId: 'seed-operation',
    roundNo: 1,
    httpAttempts: 1,
    repairUsed: 0,
    latencyMs: 1,
    status: 'SUCCEEDED',
    errorCode: null,
    callKind: 'INTERPRETATION',
    modelProfileFingerprint: 'f'.repeat(64),
    inputTokenCount: null,
    outputTokenCount: null,
    costMicrounits: null,
    windowContentResult: { kind: 'PROPOSED' },
    windowBoundaryReview: {
      decision: 'CLOSE',
      reasonCode: 'SEED_COMPLETE',
      openClaimSpanIds: [],
      revisitTrigger: null,
    },
    consolidationJudgment: null,
    createdAtMs: 3,
  });
  files.forEach((file, index) => {
    const cognitionId = `seed-cognition-${index + 1}`;
    const revisionId = `seed-revision-${index + 1}`;
    const interpretationId = `seed-interpretation-${index + 1}`;
    repository.insertInterpretation({
      interpretationId,
      operationId: 'seed-operation',
      modelCallId: 'seed-call',
      roundNo: 1,
      statement: `Seed durable claim ${index + 1}`,
      proposedType: 'WorldClaim',
      applicability: broadApplicability,
      proposedAllowedInfluence: index === 0 ? ['RETRIEVAL', 'REASONING'] : ['RETRIEVAL', 'PLANNING'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertionStatus: 'SOURCE_ASSERTED_UNVERIFIED',
      rationaleSummary: 'seed',
      targetSpanIds: [file.evidenceSpanId],
      sourceRevisionIds: [file.sourceRevisionId],
      relationJudgments: [],
      createdAtMs: 3,
    });
    repository.insertCognitionWithFirstRevision({
      cognitionId,
      revisionId,
      statement: `Seed durable claim ${index + 1}`,
      type: 'WorldClaim',
      applicability: broadApplicability,
      allowedInfluence: index === 0 ? ['RETRIEVAL', 'REASONING'] : ['RETRIEVAL', 'PLANNING'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'SOURCE_ASSERTED_UNVERIFIED',
      createdByOperationId: 'seed-operation',
      basisSpanRefs: [
        {
          evidenceSpanId: file.evidenceSpanId,
          sourceRevisionId: file.sourceRevisionId,
          sourceId: file.sourceId,
          ordinal: 0,
        },
      ],
      createdAtMs: 3,
    });
    repository.insertProposal({
      proposalId: `seed-proposal-${index + 1}`,
      proposalIdentity: `seed-identity-${index + 1}`,
      operationId: 'seed-operation',
      interpretationId,
      canonicalStatement: `Seed durable claim ${index + 1}`,
      statementDigest: digestOfStatement(`Seed durable claim ${index + 1}`),
      type: 'WorldClaim',
      applicability: broadApplicability,
      effectiveAllowedInfluence: index === 0 ? ['RETRIEVAL', 'REASONING'] : ['RETRIEVAL', 'PLANNING'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertionStatus: 'SOURCE_ASSERTED_UNVERIFIED',
      disposition: 'COMMITTED',
      cognitionId,
      createdAtMs: 3,
    });
  });
  repository.ensureDistillationState({
    subjectKey: 'subject-1',
    subjectKind: 'CONVERSATION_STREAM',
    agentRegistrationId: null,
    connectorInstallationId: null,
    nativeSessionId: null,
    sourceRevisionId: null,
    processorVersion: 'episode-v1',
    nowMs: 3,
  });
  const episode = repository.createConversationEpisode({
    episodeId: 'episode-1',
    subjectKey: 'subject-1',
    startSeq: 1,
    processorVersion: 'episode-v1',
    createdAtMs: 3,
  });
  repository.insertCoverageSegment({
    segmentId: 'segment-1',
    subjectKey: 'subject-1',
    episodeId: episode.episodeId,
    contractVersion: 'P2_EPISODE_V1',
    channel: 'AUTOMATIC',
    kind: 'COVERED',
    startSeq: 1,
    endSeq: 2,
    scanThroughSeq: 2,
    partialThroughOrdinal: 0,
    sourceRevisionRefs: files.map((file) => file.sourceRevisionId),
    evidenceSpanRefs: files.map((file) => file.evidenceSpanId),
    overlapRevisionRefs: null,
    windowStatus: 'COVERED',
    windowResult: { kind: 'COVERED_NO_CANDIDATE', reasonCode: 'SEED_CANDIDATES_COMMITTED' },
    boundaryReview: {
      decision: 'CLOSE',
      reasonCode: 'EPISODE_COMPLETE',
      openClaimSpanIds: [],
      revisitTrigger: null,
    },
    revisitTrigger: null,
    gapCode: null,
    operationId: 'seed-operation',
    createdAtMs: 3,
  });
  repository.updateConversationEpisode({
    episodeId: episode.episodeId,
    endSeq: 2,
    boundaryReasonCode: 'EPISODE_COMPLETE',
    openClaimSpanRefs: [],
    close: true,
    updatedAtMs: 3,
  });

  let calls = 0;
  let profileActive = true;
  let grantGeneration = 1;
  const inputGrantChanges = new Map<string, number>();
  let deletionGeneration = 0;
  let afterResponse: (() => void) | null = null;
  const requests: CognitionModelRequest[] = [];
  const adapter: CognitionModelPort = {
    interpret: async (request) => {
      requests.push(request);
      const batch = respond(request, ++calls);
      afterResponse?.();
      return { batch, httpAttempts: 1, repairsUsed: 0 };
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
    checkEligibility: (request: DataEligibilityRequest) => {
      const sourceId = request.scope.source.mode === 'EXACT' ? request.scope.source.value : null;
      const generation = grantGeneration + (sourceId === null ? 0 : (inputGrantChanges.get(sourceId) ?? 0));
      return {
        eligible: true,
        generation,
        matchedGrants: [
          {
            permissionId: sourceId === null ? 'grant-1' : `grant-${sourceId}`,
            useKind: 'MODEL_PROCESSING' as const,
            userId: request.userId,
            scope: request.scope,
            state: 'granted' as const,
            generation,
            retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
            createdAtMs: 1,
            updatedAtMs: generation,
          },
        ],
      };
    },
    deletionBarrierFor: () => (deletionGeneration === 0 ? null : { generation: deletionGeneration, sourceGeneration: 1 }),
  };
  const configurationStore = new SqliteConfigurationRepository(database);
  const dependencies = {
    repository,
    organizationRepository: new CognitionOrganizationStore(database, readModels),
    workshopRepository,
    canonicalDirectSignalCount: () => 0,
    sourceEvidence,
    dataLifecycle,
    modelResolver: async () => (profileActive ? model : null),
    policy: { snapshot: () => null, frozen: () => null, prepared: () => undefined },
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
    retryPolicy: { maxAttempts: 3, delayMs: () => 0 },
    claimLeaseMs: 30_000,
  } satisfies CognitionDependencies;
  const cognition = new Cognition(dependencies);
  const schedule = () => scheduleConsolidationCuts(dependencies, episode.episodeId, 'subject-1', Date.now());
  const drain = async (owner = cognition) => {
    for (let pass = 0; pass < 8; pass += 1) {
      const claim = owner.claimDue(Date.now() + 60_000, 1)[0];
      if (claim === undefined) return;
      await expect(owner.executeClaim(claim, new AbortController().signal)).resolves.toBeUndefined();
    }
    throw new Error('consolidation work did not converge');
  };
  return {
    database,
    repository,
    workshopRepository,
    dependencies,
    cognition,
    requests,
    files,
    schedule,
    drain,
    mutateAfterResponse: (mutation: () => void) => {
      afterResponse = mutation;
    },
    driftGrant: () => {
      grantGeneration += 1;
    },
    driftInputGrant: (operationId: string) => {
      const snapshot = repository.getOperation(operationId)?.permissionSnapshot;
      if (snapshot === null || snapshot === undefined || !('inputPermissions' in snapshot)) throw new Error('frozen input permissions missing');
      const second = snapshot.inputPermissions?.[1];
      if (second?.permissionScope.source.mode !== 'EXACT') throw new Error('independent second Source grant missing');
      const sourceId = second.permissionScope.source.value;
      inputGrantChanges.set(sourceId, (inputGrantChanges.get(sourceId) ?? 0) + 1);
    },
    driftProfile: () => {
      profileActive = false;
    },
    driftDeletion: () => {
      deletionGeneration += 1;
    },
  };
}

function operationState(database: SqliteDatabase, operationId: string) {
  return database.get<{ state: string; failure: string | null; result: string | null }>(
    `SELECT state, failure_code AS failure, result_revision_id AS result
     FROM cg_operations WHERE operation_id = ?`,
    operationId,
  );
}

describe('P2-03B Cognition consolidation owner', () => {
  it('atomically persists an episode schedule', async () => {
    const harness = await setup();
    harness.database.exec(`CREATE TRIGGER reject_consolidation_cut
      BEFORE INSERT ON cg_consolidation_cuts
      BEGIN
        SELECT RAISE(ABORT, 'TEST_REJECT_CONSOLIDATION_CUT');
      END`);

    expect(harness.schedule).toThrow('TEST_REJECT_CONSOLIDATION_CUT');
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_operations WHERE operation_kind='CONSOLIDATION'`)?.count).toBe(0);
    expect(
      harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_triggers WHERE processor_version='global-cognition-consolidation-v1'`)?.count,
    ).toBe(0);
  });

  it('freezes a bounded cut and records a strict zero-candidate NO_CHANGE through the owner lane', async () => {
    const harness = await setup();
    const [operationId] = harness.schedule();
    expect(operationId).toBeDefined();
    await harness.drain();
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toMatchObject({
      triggerKind: 'CONSOLIDATION',
      consolidationRevisionIds: ['seed-revision-1', 'seed-revision-2'],
      allowedInfluenceCaps: { WorldClaim: ['RETRIEVAL'] },
    });
    expect(operationState(harness.database, operationId!)).toMatchObject({
      state: 'completed',
      result: null,
    });
    expect(harness.database.get(`SELECT operation_kind AS operationKind FROM cg_operations WHERE operation_id = ?`, operationId!)).toEqual({
      operationKind: 'CONSOLIDATION',
    });
    expect(
      harness.database.get(
        `SELECT call_kind AS callKind,
              json_extract(consolidation_judgment_json, '$.decision') AS decision
       FROM cg_model_calls WHERE operation_id = ?`,
        operationId!,
      ),
    ).toEqual({ callKind: 'CONSOLIDATION', decision: 'NO_CHANGE' });
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_interpretations WHERE operation_id = ?`, operationId!)?.count).toBe(0);
    const process = harness.workshopRepository.readWorkshopProcess(operationId!, null, 100);
    expect(process?.artifacts.map((artifact) => artifact.kind)).toEqual(['CONSOLIDATION_CUT', 'MODEL_CALL']);
    new CognitionWorkshopReadModel(harness.database).applyOperations([operationId!], 6);
    expect(
      harness.database.all(
        `SELECT artifact_kind AS kind FROM app_workshop_fts
       WHERE app_workshop_fts MATCH 'CONSOLIDATION' ORDER BY artifact_kind`,
      ),
    ).toEqual([{ kind: 'CONSOLIDATION_CUT' }, { kind: 'MODEL_CALL' }, { kind: 'OPERATION' }]);
  });

  it('routes PROPOSE through Proposal/Admission and preserves influence intersection plus DENY union', async () => {
    const harness = await setup((request) => mergeProposal(request));
    harness.repository.applyConsolidationDeniedAgents('seed-cognition-1', ['agent-a'], 'user-1', 4);
    harness.mutateAfterResponse(() => {
      harness.repository.applyConsolidationDeniedAgents('seed-cognition-2', ['agent-b'], 'user-1', 5);
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    const result = operationState(harness.database, operationId!);
    expect(result).toMatchObject({ state: 'completed' });
    expect(result?.result).not.toBeNull();
    expect(
      harness.database.get(
        `SELECT allowed_influence_json AS influence FROM cg_revisions
       WHERE cognitive_revision_id = ?`,
        result!.result!,
      ),
    ).toEqual({ influence: '["RETRIEVAL"]' });
    expect(
      harness.database.all(
        `SELECT exception.agent_registration_id AS agentId
       FROM cg_delivery_exceptions AS exception
       JOIN cg_revisions AS revision ON revision.cognition_id = exception.cognition_id
       WHERE revision.cognitive_revision_id = ? ORDER BY exception.agent_registration_id`,
        result!.result!,
      ),
    ).toEqual([{ agentId: 'agent-a' }, { agentId: 'agent-b' }]);
    expect(
      harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_proposals WHERE operation_id = ? AND disposition = 'COMMITTED'`, operationId!)
        ?.count,
    ).toBe(1);
  });

  it('atomically merges every named current head through existing lineage and admission owners', async () => {
    const harness = await setup((request) => mergeProposal(request));
    harness.repository.insertAdmissionDecision({
      admissionDecisionId: 'seed-relation-decision',
      operationId: 'seed-operation',
      proposalId: 'seed-proposal-1',
      decision: 'ACCEPT',
      reasonCode: 'ADMITTED_NEW_COGNITION',
      explanation: null,
      resultCognitionId: 'seed-cognition-1',
      resultRevisionId: 'seed-revision-1',
      createdAtMs: 4,
    });
    harness.repository.insertSemanticRelation({
      relationId: 'seed-relation',
      fromRevisionId: 'seed-revision-1',
      toRevisionId: 'seed-revision-2',
      relation: 'SUPPORTS',
      explanation: 'seed',
      admissionDecisionId: 'seed-relation-decision',
      createdByOperationId: 'seed-operation',
      createdAtMs: 4,
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    const result = operationState(harness.database, operationId!);
    expect(result).toMatchObject({ state: 'completed' });
    expect(result?.result).not.toBeNull();
    expect(
      harness.database.all(
        `SELECT parent_revision_id AS parentRevisionId, relation
       FROM cg_revision_parents WHERE cognitive_revision_id=? ORDER BY parent_revision_id`,
        result!.result!,
      ),
    ).toEqual([
      { parentRevisionId: 'seed-revision-1', relation: 'MERGES' },
      { parentRevisionId: 'seed-revision-2', relation: 'MERGES' },
    ]);
    expect(
      harness.database.all(
        `SELECT cognition_id AS cognitionId,current_revision_id AS revisionId,
              lifecycle_state AS lifecycle
       FROM cg_cognitions ORDER BY cognition_id`,
      ),
    ).toEqual([
      { cognitionId: 'seed-cognition-1', revisionId: result!.result!, lifecycle: 'ACTIVE' },
      { cognitionId: 'seed-cognition-2', revisionId: 'seed-revision-2', lifecycle: 'WITHDRAWN' },
    ]);
    expect(harness.database.get('SELECT active_head_count AS count FROM cg_owner_state')).toEqual({ count: 1 });
    expect(harness.database.get(`SELECT lifecycle_state AS lifecycle FROM cg_relations WHERE relation_id='seed-relation'`)).toEqual({
      lifecycle: 'HISTORICAL',
    });
    expect(
      harness.database.get(
        `SELECT decision,reason_code AS reasonCode,result_revision_id AS revisionId
       FROM cg_admission_decisions WHERE operation_id=?`,
        operationId!,
      ),
    ).toEqual({
      decision: 'MERGE',
      reasonCode: 'MULTI_HEAD_SEMANTIC_MERGE',
      revisionId: result!.result!,
    });
    // Production applies Hive receipts inside completeProjectionQuantum's
    // canonical projection transaction; this direct owner probe mirrors it.
    harness.database.transaction(() => {
      new CognitionHiveReadModel(harness.database).applyCognitions(['seed-cognition-1', 'seed-cognition-2'], 6);
    });
    expect(
      harness.database.all(
        `SELECT cognition_id AS cognitionId,cognitive_revision_id AS revisionId
       FROM app_cognition_hive_cells ORDER BY cognition_id`,
      ),
    ).toEqual([{ cognitionId: 'seed-cognition-1', revisionId: result!.result! }]);
    const process = harness.workshopRepository.readWorkshopProcess(operationId!, null, 100);
    expect(process?.artifacts.some((artifact) => artifact.kind === 'ADMISSION' && artifact.record.reasonCode === 'MULTI_HEAD_SEMANTIC_MERGE')).toBe(true);
    expect(harness.database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('admits multiple non-SAME semantic relations from one interpretation without a second owner', async () => {
    const harness = await setup((request) => multiRelationProposal(request));
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toMatchObject({ state: 'completed' });
    expect(
      harness.database.all(
        `SELECT relation_type AS relationType,state
       FROM cg_relation_candidates WHERE operation_id=? ORDER BY relation_type`,
        operationId!,
      ),
    ).toEqual([
      { relationType: 'CONTRADICTS', state: 'ACCEPTED' },
      { relationType: 'SUPPORTS', state: 'ACCEPTED' },
    ]);
    expect(
      harness.database.all(
        `SELECT relation_type AS relationType,lifecycle_state AS lifecycle
       FROM cg_relations WHERE created_by_operation_id=? ORDER BY relation_type`,
        operationId!,
      ),
    ).toEqual([
      { relationType: 'CONTRADICTS', lifecycle: 'ACTIVE' },
      { relationType: 'SUPPORTS', lifecycle: 'ACTIVE' },
    ]);
    expect(harness.database.get('SELECT active_head_count AS count FROM cg_owner_state')).toEqual({ count: 3 });
  });

  it('rejects mixed SAME and non-SAME judgments at the owner boundary with zero interpretation writes', async () => {
    const harness = await setup((request) => {
      const batch = mergeProposal(request);
      return {
        ...batch,
        interpretations: [
          {
            ...batch.interpretations[0]!,
            relations: [batch.interpretations[0]!.relations[0]!, { ...batch.interpretations[0]!.relations[1]!, kind: 'SUPPORTS' as const }],
          },
        ],
      };
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toEqual({
      state: 'failed',
      failure: 'MODEL_OUTPUT_INVALID',
      result: null,
    });
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_interpretations WHERE operation_id=?`, operationId!)?.count).toBe(0);
  });

  it('rejects overlapping merge groups before any interpretation or lineage write', async () => {
    const harness = await setup((request) => {
      const batch = mergeProposal(request);
      return {
        ...batch,
        interpretations: [batch.interpretations[0]!, { ...batch.interpretations[0]!, statement: 'Overlapping second synthesis' }],
      };
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toEqual({
      state: 'failed',
      failure: 'MODEL_OUTPUT_INVALID',
      result: null,
    });
    expect(harness.database.get(`SELECT COUNT(*) AS count FROM cg_interpretations WHERE operation_id=?`, operationId!)).toEqual({ count: 0 });
    expect(harness.database.get(`SELECT COUNT(*) AS count FROM cg_revision_parents WHERE relation='MERGES'`)).toEqual({
      count: 0,
    });
  });

  it('stales a prepared cut whose head moves before any model request leaves Core', async () => {
    const harness = await setup((request) => mergeProposal(request));
    const [operationId] = harness.schedule();
    const claim = harness.cognition.claimDue(Date.now() + 60_000, 1)[0]!;
    const operation = harness.repository.getOperation(operationId!)!;
    const cut = harness.repository.getConsolidationCut(operationId!)!;
    harness.repository.updateTriggerTargetRefs(
      operation.triggerId,
      cut.evidenceSpanRefs[0]!.sourceRevisionId,
      cut.evidenceSpanRefs,
      [],
      operation.observedDeletionGeneration,
    );
    expect(
      harness.repository.transitionOperation(operationId!, claim.claimToken, {
        state: 'target_resolved',
        nextRunAtMs: null,
      }),
    ).toBe(true);
    const file = harness.files[0]!;
    harness.repository.insertRevisionSuccessor({
      revisionId: 'pre-egress-drift',
      cognitionId: 'seed-cognition-1',
      revisionNo: 2,
      statement: 'pre-egress current head',
      type: 'WorldClaim',
      applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'seed-operation',
      parentRevisionId: 'seed-revision-1',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [
        {
          evidenceSpanId: file.evidenceSpanId,
          sourceRevisionId: file.sourceRevisionId,
          ordinal: 0,
        },
      ],
      createdAtMs: 5,
    });
    expect(harness.repository.compareAndSwapHead('seed-cognition-1', 'seed-revision-1', 'pre-egress-drift')).toBe(true);
    await expect(harness.cognition.executeClaim(claim, new AbortController().signal)).resolves.toBeUndefined();
    expect(harness.requests).toHaveLength(0);
    expect(operationState(harness.database, operationId!)).toEqual({
      state: 'conflict',
      failure: 'CONSOLIDATION_HEAD_CUT_STALE',
      result: null,
    });
  });

  it.each([
    ['head cut', 'CONSOLIDATION_HEAD_CUT_STALE'],
    ['evidence cut', 'CONSOLIDATION_EVIDENCE_CUT_STALE'],
    ['deletion barrier', 'DISCARDED_DELETED_GENERATION'],
    ['grant', 'MODEL_PERMISSION_SNAPSHOT_STALE'],
    ['input grant', 'MODEL_PERMISSION_SNAPSHOT_STALE'],
    ['profile', 'MODEL_PROFILE_SNAPSHOT_STALE'],
  ] as const)('commits zero business facts when the frozen %s drifts after model I/O', async (kind, code) => {
    const harness = await setup((request) => mergeProposal(request));
    harness.mutateAfterResponse(() => {
      if (kind === 'head cut') {
        const file = harness.files[0]!;
        harness.repository.insertRevisionSuccessor({
          revisionId: 'drift-revision',
          cognitionId: 'seed-cognition-1',
          revisionNo: 2,
          statement: 'new current head',
          type: 'WorldClaim',
          applicability: broadApplicability,
          allowedInfluence: ['RETRIEVAL'],
          temporalValidity: { kind: 'STANDING' },
          uncertainty: 0.1,
          assertion: 'AUTO_DERIVED',
          createdByOperationId: 'seed-operation',
          parentRevisionId: 'seed-revision-1',
          parentRelation: 'REVISES',
          revisionLifecycle: 'ACTIVE',
          basisSpanRefs: [
            {
              evidenceSpanId: file.evidenceSpanId,
              sourceRevisionId: file.sourceRevisionId,
              ordinal: 0,
            },
          ],
          createdAtMs: 5,
        });
        expect(harness.repository.compareAndSwapHead('seed-cognition-1', 'seed-revision-1', 'drift-revision')).toBe(true);
      } else if (kind === 'evidence cut') {
        harness.database.run(`UPDATE se_sources SET lifecycle_state = 'CONTENT_REMOVED' WHERE source_id = ?`, harness.files[0]!.sourceId);
      } else if (kind === 'grant') harness.driftGrant();
      else if (kind === 'input grant') harness.driftInputGrant(operationId!);
      else if (kind === 'deletion barrier') harness.driftDeletion();
      else harness.driftProfile();
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toMatchObject({
      state:
        kind === 'grant' || kind === 'input grant' || kind === 'profile' ? 'failed' : kind === 'deletion barrier' ? 'discarded_deleted_generation' : 'conflict',
      failure: code,
      result: null,
    });
    const workshop = new CognitionWorkshopReadModel(harness.database);
    workshop.applyOperations([operationId!], 6);
    expect(workshop.row(operationId!)?.detailCode).toBe(code);
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_proposals WHERE operation_id = ?`, operationId!)?.count).toBe(0);
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_interpretations WHERE operation_id = ?`, operationId!)?.count).toBe(0);
  });

  it('rejects a foreign model reference before recording any interpretation', async () => {
    const harness = await setup((request) => {
      const batch = proposal(request);
      return {
        ...batch,
        interpretations: [{ ...batch.interpretations[0]!, targetSpanIds: ['foreign-span'] }],
      };
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toMatchObject({
      state: 'failed',
      failure: 'MODEL_OUTPUT_INVALID',
      result: null,
    });
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_interpretations WHERE operation_id = ?`, operationId!)?.count).toBe(0);
  });

  it('rejects a Cognition revision disguised as a Source revision at the owner boundary', async () => {
    const harness = await setup((request) => {
      const batch = proposal(request);
      return {
        ...batch,
        interpretations: [{ ...batch.interpretations[0]!, sourceRevisionIds: ['seed-revision-1'] }],
      };
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toMatchObject({
      state: 'failed',
      failure: 'MODEL_OUTPUT_INVALID',
      result: null,
    });
  });

  it('retries a transient remote failure through the same durable operation after restart', async () => {
    const harness = await setup((_request, call) => {
      if (call === 1) {
        throw new CognitionModelTransientFailure('MODEL_REQUEST_TIMEOUT', 'timeout', null, 1);
      }
      return noChange();
    });
    const [operationId] = harness.schedule();
    const first = harness.cognition.claimDue(Date.now() + 60_000, 1)[0];
    await expect(harness.cognition.executeClaim(first!, new AbortController().signal)).resolves.toBeUndefined();
    expect(operationState(harness.database, operationId!)).toMatchObject({ state: 'retry_pending' });
    await harness.drain(new Cognition(harness.dependencies));
    expect(operationState(harness.database, operationId!)).toMatchObject({ state: 'completed' });
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_consolidation_cuts WHERE operation_id = ?`, operationId!)?.count).toBe(1);
    expect(harness.database.all(`SELECT status FROM cg_model_calls WHERE operation_id = ? ORDER BY round_no`, operationId!)).toEqual([
      { status: 'TRANSIENT_FAILURE' },
      { status: 'SUCCEEDED' },
    ]);
  });

  it('does not retry model egress after the frozen grant changes', async () => {
    const harness = await setup((_request, call) => {
      if (call === 1) {
        throw new CognitionModelTransientFailure('MODEL_REQUEST_TIMEOUT', 'timeout', null, 1);
      }
      return noChange();
    });
    const [operationId] = harness.schedule();
    const claim = harness.cognition.claimDue(Date.now() + 60_000, 1)[0]!;
    await expect(harness.cognition.executeClaim(claim, new AbortController().signal)).resolves.toBeUndefined();
    harness.driftGrant();
    await harness.drain(new Cognition(harness.dependencies));
    expect(harness.requests).toHaveLength(1);
    expect(operationState(harness.database, operationId!)).toEqual({
      state: 'failed',
      failure: 'MODEL_PERMISSION_SNAPSHOT_STALE',
      result: null,
    });
  });

  it('reuses the exact successful model receipt after an apply crash and restart', async () => {
    const harness = await setup((request) => proposal(request, 2));
    let writes = 0;
    const original = harness.repository.applyConsolidationDeniedAgents.bind(harness.repository);
    harness.repository.applyConsolidationDeniedAgents = (...args) => {
      writes += 1;
      if (writes === 2) throw new Error('injected second proposal failure');
      original(...args);
    };
    const [operationId] = harness.schedule();
    const claim = harness.cognition.claimDue(Date.now() + 60_000, 1)[0];
    await expect(harness.cognition.executeClaim(claim!, new AbortController().signal)).rejects.toThrow('injected second proposal failure');
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_proposals WHERE operation_id = ?`, operationId!)?.count).toBe(0);
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_cognitions WHERE created_at_ms > 3`)?.count).toBe(0);
    harness.cognition.failClaim(claim!, { errorCode: 'SYNTHETIC_APPLY_CRASH' });
    harness.repository.applyConsolidationDeniedAgents = original;
    await harness.drain(new Cognition(harness.dependencies));

    expect(harness.requests).toHaveLength(1);
    expect(operationState(harness.database, operationId!)).toMatchObject({ state: 'completed' });
    expect(
      harness.database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_model_calls
       WHERE operation_id = ? AND status='SUCCEEDED'`,
        operationId!,
      )?.count,
    ).toBe(1);
  });

  it('refuses to plan an unbounded DENY union instead of truncating it', async () => {
    const harness = await setup();
    for (let index = 0; index < 65; index += 1) {
      const id = `overflow-agent-${index}`;
      harness.database.run(`INSERT INTO uc_agent_registrations VALUES (?, 'codex', ?, 1, 1)`, id, id);
      harness.repository.applyConsolidationDeniedAgents('seed-cognition-1', [id], 'user-1', 4);
    }
    expect(harness.schedule()).toEqual([]);
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_operations WHERE operation_kind = 'CONSOLIDATION'`)?.count).toBe(0);
  });

  it('queries DENY only for the bounded cut after selecting more heads than the SQLite variable limit', async () => {
    const harness = await setup();
    harness.database.exec(`
      WITH digits(value) AS (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)),
      numbers(value) AS (
        SELECT a.value + 10*b.value + 100*c.value + 1000*d.value + 10000*e.value
        FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e
        WHERE a.value + 10*b.value + 100*c.value + 1000*d.value + 10000*e.value < 33000
      )
      INSERT INTO cg_cognitions (cognition_id,current_revision_id,lifecycle_state,created_at_ms)
      SELECT 'bulk-cognition-' || printf('%05d',value), NULL, 'ACTIVE', 3 FROM numbers;

      INSERT INTO cg_revisions
        (cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,
         applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,created_by_operation_id,lifecycle_state,created_at_ms)
      SELECT 'bulk-revision-' || substr(cognition_id,-5), cognition_id, 1,
             'Bulk durable claim ' || substr(cognition_id,-5), 'WorldClaim',
             '${JSON.stringify(broadApplicability)}', '["RETRIEVAL"]', 'STANDING', 0.1,
             'SOURCE_ASSERTED_UNVERIFIED', 'seed-operation', 'ACTIVE', 3
      FROM cg_cognitions WHERE cognition_id LIKE 'bulk-cognition-%';

      UPDATE cg_cognitions
      SET current_revision_id='bulk-revision-' || substr(cognition_id,-5)
      WHERE cognition_id LIKE 'bulk-cognition-%';

      INSERT INTO cg_revision_evidence
        (cognitive_revision_id,evidence_span_id,source_revision_id,link_role,ordinal)
      SELECT 'bulk-revision-' || substr(cognition.cognition_id,-5), seed.evidence_span_id,
             seed.source_revision_id, 'BASIS', 0
      FROM cg_cognitions AS cognition
      CROSS JOIN (SELECT evidence_span_id,source_revision_id FROM cg_revision_evidence LIMIT 1) AS seed
      WHERE cognition.cognition_id LIKE 'bulk-cognition-%';

      INSERT INTO cg_proposals
        (proposal_id,proposal_identity,operation_id,canonical_statement,statement_digest,
         cognition_type,applicability_json,allowed_influence_json,temporal_validity,uncertainty,
         assertion_status,disposition,cognition_id,created_at_ms)
      SELECT 'bulk-proposal-' || substr(cognition_id,-5),
             'bulk-identity-' || substr(cognition_id,-5), 'seed-operation',
             'Bulk durable claim ' || substr(cognition_id,-5),
             'bulk-digest-' || substr(cognition_id,-5), 'WorldClaim',
             '${JSON.stringify(broadApplicability)}', '["RETRIEVAL"]', 'STANDING', 0.1,
             'SOURCE_ASSERTED_UNVERIFIED', 'COMMITTED', cognition_id, 3
      FROM cg_cognitions WHERE cognition_id LIKE 'bulk-cognition-%';
    `);
    harness.repository.applyConsolidationDeniedAgents('bulk-cognition-00000', ['agent-a'], 'user-1', 4);
    harness.repository.applyConsolidationDeniedAgents('bulk-cognition-32999', ['agent-b'], 'user-1', 4);
    const originalAll = harness.database.all.bind(harness.database);
    let maximumParameters = 0;
    harness.database.all = (<T>(sql: string, ...parameters: SqliteValue[]): T[] => {
      maximumParameters = Math.max(maximumParameters, parameters.length);
      return originalAll<T>(sql, ...parameters);
    }) as SqliteDatabase['all'];

    const cuts = harness.repository.planConsolidationCuts({ episodeId: 'episode-1', subjectKey: 'subject-1' });

    expect(cuts).toHaveLength(COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE);
    expect(cuts.flatMap((cut) => cut.inputRevisionIds)).toHaveLength(COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE * COGNITION_CONSOLIDATION_MAX_HEADS);
    expect(cuts[0]?.deniedAgentIds).toEqual(['agent-a']);
    expect(cuts.flatMap((cut) => cut.deniedAgentIds)).not.toContain('agent-b');
    expect(maximumParameters).toBeLessThanOrEqual(COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE * COGNITION_CONSOLIDATION_MAX_HEADS);
  }, 30_000);

  it('stales the whole cut when the post-model DENY union grows beyond its bound', async () => {
    const harness = await setup((request) => proposal(request));
    harness.mutateAfterResponse(() => {
      for (let index = 0; index < 65; index += 1) {
        const id = `late-agent-${index}`;
        harness.database.run(`INSERT INTO uc_agent_registrations VALUES (?, 'codex', ?, 1, 1)`, id, id);
        harness.repository.applyConsolidationDeniedAgents('seed-cognition-1', [id], 'user-1', 5);
      }
    });
    const [operationId] = harness.schedule();
    await harness.drain();
    expect(operationState(harness.database, operationId!)).toEqual({
      state: 'conflict',
      failure: 'CONSOLIDATION_DENY_CUT_UNBOUNDED',
      result: null,
    });
    expect(harness.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_proposals WHERE operation_id = ?`, operationId!)?.count).toBe(0);
  });
});
