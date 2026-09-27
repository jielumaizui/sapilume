import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { Cognition } from '../../modules/cognition/cognition.js';
import { CognitionConfiguration } from '../../modules/cognition/cognition-configuration.js';
import type { CognitionDependencies } from '../../modules/cognition/cognition-dependencies.js';
import type { CognitionInterpretationBatch, CognitionModelPort, CognitionModelRequest } from '../../modules/cognition/cognition-model-port.js';
import { DistillationConfiguration } from '../../modules/cognition/distillation-configuration.js';
import type { DataEligibilityRequest } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { CognitionOrganizationStore } from './cognition-organization-store.js';
import { SqliteCognitionPortableExportRepository } from './cognition-portable-export-repository.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { CognitionWorkshopStore } from './cognition-workshop-store.js';
import { WorkshopDetailResponseSchema } from '../loopback-http/contracts/workshop.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  runAllCleanups('judgment-standard proposal fixture cleanup failed', [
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

const applicability = {
  summary: 'Choosing a production dependency',
  activities: ['dependency selection'],
  objects: ['production dependency'],
  toolsTechnologies: [],
  environments: ['production'],
  audiences: [],
};

const payload = {
  trigger: {
    decisionDomain: 'dependency selection',
    situationSummary: 'A production dependency has meaningful reversal cost.',
    requiredCues: ['production dependency'],
    excludedCues: ['throwaway spike'],
  },
  judgmentMoves: [{ kind: 'COMPARE' as const, prompt: 'Compare reversible cost before committing.', materiality: 'REQUIRED' as const }],
  evidenceRequirements: [
    {
      role: 'MISSING_CONDITION' as const,
      description: 'Record the migration and rollback cost.',
      acceptableSourceKindIds: ['USER_COMMAND' as const],
      minIndependentGroups: 2,
      requiresObjectiveObservation: false,
    },
  ],
  applicability,
  recommendedObservation: 'Record the actual rollback effort after the decision.',
};

function seedSpan(database: SqliteDatabase, ordinal: number, origin: string, statement: string, evidenceKind: 'USER' | 'DOCUMENT') {
  const sourceId = `source-${ordinal}`;
  const revisionId = `source-revision-${ordinal}`;
  const evidenceId = `evidence-${ordinal}`;
  const spanId = `span-${ordinal}`;
  const contentId = `content-${ordinal}`;
  const bytes = Buffer.from(statement);
  const digest = createHash('sha256').update(bytes).digest('hex');
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, native_session_id,
       source_generation, lifecycle_state, created_at_ms
     ) VALUES (?, 'user-1', ?, ?, NULL, 1, 'ACTIVE', ?)`,
    sourceId,
    evidenceKind === 'USER' ? 'USER_COMMAND' : 'FILE',
    Buffer.from(origin),
    ordinal,
  );
  database.run(`INSERT INTO se_content_objects VALUES (?, ?, ?, ?, ?, NULL)`, contentId, digest, bytes.length, bytes, ordinal);
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, revision_seq, revision_kind, completeness,
       content_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES (?, ?, 1, ?, 'COMPLETE', ?, 1, 0, ?, ?, ?)`,
    revisionId,
    sourceId,
    evidenceKind === 'USER' ? 'USER_COMMAND_RECORDED' : 'FILE_IMPORTED',
    contentId,
    ordinal,
    ordinal,
    ordinal,
  );
  database.run(
    `INSERT INTO se_evidence (
       evidence_id, source_revision_id, role, fragment_ordinal,
       agent_registration_id, portable_origin_id, created_at_ms
     ) VALUES (?, ?, ?, 0, NULL, NULL, ?)`,
    evidenceId,
    revisionId,
    evidenceKind,
    ordinal,
  );
  database.run(`INSERT INTO se_evidence_spans VALUES (?, ?, 0, ?, ?, NULL, NULL, ?)`, spanId, evidenceId, bytes.length, digest, ordinal);
  return { spanId, revisionId };
}

function seedRepeatedSpans(database: SqliteDatabase, statement: string) {
  const text = [statement, statement, statement].join('\n');
  const bytes = Buffer.from(text);
  const digest = createHash('sha256').update(bytes).digest('hex');
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, native_session_id,
       source_generation, lifecycle_state, created_at_ms
     ) VALUES ('source-1', 'user-1', 'USER_COMMAND', ?, NULL, 1, 'ACTIVE', 1)`,
    Buffer.from('origin-a'),
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-1', ?, ?, ?, 1, NULL)`, digest, bytes.length, bytes);
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, revision_seq, revision_kind, completeness,
       content_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES ('source-revision-1', 'source-1', 1, 'USER_COMMAND_RECORDED', 'COMPLETE',
       'content-1', 1, 0, 1, 1, 1)`,
  );
  return [0, 1, 2].map((index) => {
    const evidenceId = `evidence-${index + 1}`;
    const spanId = `span-${index + 1}`;
    const start = index * (Buffer.byteLength(statement) + 1);
    const end = start + Buffer.byteLength(statement);
    const quoteDigest = createHash('sha256').update(statement).digest('hex');
    database.run(
      `INSERT INTO se_evidence (
         evidence_id, source_revision_id, role, fragment_ordinal,
         agent_registration_id, portable_origin_id, created_at_ms
       ) VALUES (?, 'source-revision-1', 'USER', ?, NULL, NULL, 1)`,
      evidenceId,
      index,
    );
    database.run(`INSERT INTO se_evidence_spans VALUES (?, ?, ?, ?, ?, NULL, NULL, 1)`, spanId, evidenceId, start, end, quoteDigest);
    return { spanId, revisionId: 'source-revision-1' };
  });
}

async function setup(input: {
  readonly author: 'EXACT_USER' | 'ABSENT';
  readonly independent: boolean;
  readonly evidenceKind?: 'USER' | 'DOCUMENT';
  readonly withRelation?: 'REFINES' | 'CONTRADICTS';
  readonly formationEnabled?: boolean;
  readonly extraUncitedTarget?: boolean;
}) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-judgment-proposal-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const statement = 'Always compare reversible cost before adopting a production dependency.';
  const refs = input.independent
    ? [
        seedSpan(database, 1, 'origin-a', statement, input.evidenceKind ?? 'USER'),
        seedSpan(database, 2, 'origin-b', `${statement} This was repeated.`, input.evidenceKind ?? 'USER'),
        seedSpan(database, 3, 'origin-c', `${statement} This was repeated again.`, input.evidenceKind ?? 'USER'),
        ...(input.extraUncitedTarget ? [seedSpan(database, 4, 'origin-d', `${statement} This input was not cited.`, input.evidenceKind ?? 'USER')] : []),
      ]
    : seedRepeatedSpans(database, statement);
  const spanIds = refs.map((ref) => ref.spanId);
  const citedSpanIds = input.extraUncitedTarget ? spanIds.slice(0, 3) : spanIds;
  const readModels = new ReadModelStore(database);
  const repository = new SqliteCognitionRepository(database, readModels);
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, readModels), { deletionBarrierFor: () => null });
  const requests: CognitionModelRequest[] = [];
  let formationEnabled = input.formationEnabled !== false;
  let directSignalCount = 0;
  let countedSignalSpanIds: readonly string[] = [];
  let authorMode = input.author;
  const adapter: CognitionModelPort = {
    async interpret(request, options) {
      requests.push(request);
      await options.attempt?.beforeSend();
      options.attempt?.settle({
        state: 'COMPLETED',
        inputTokens: 200,
        outputTokens: 100,
        latencyMs: 1,
        errorCode: null,
      });
      const batch: CognitionInterpretationBatch = {
        interpretations: [
          {
            statement,
            type: 'UserDecision',
            targetSpanIds: [...citedSpanIds],
            sourceRevisionIds: [...new Set(refs.slice(0, citedSpanIds.length).map((ref) => ref.revisionId))],
            applicability,
            allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
            temporalValidity: { kind: 'STANDING' },
            assertionStatus: 'AUTO_DERIVED',
            confidence: 0.99,
            rationaleSummary: 'The cited episodes repeat one bounded decision rule.',
            relations: input.withRelation
              ? [{ revisionId: 'target-revision-1', kind: input.withRelation, confidence: 0.8, explanation: 'The proposal relates to the current rule.' }]
              : [],
            judgmentStandard: {
              payload,
              authorEvidenceSpanId: authorMode === 'EXACT_USER' ? citedSpanIds[0]! : null,
              applicabilityEvidenceSpanIds: [citedSpanIds[0]!],
            },
          },
        ],
      };
      return { batch, httpAttempts: 1, repairsUsed: 0 };
    },
  };
  const model = {
    adapter,
    profileId: 'profile-1',
    profileGeneration: 1,
    destinationFingerprint: `sha256:${'d'.repeat(64)}`,
    capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    timeoutMs: 30_000,
  };
  const configurationStore = new SqliteConfigurationRepository(database);
  const dependencies = {
    repository,
    organizationRepository: new CognitionOrganizationStore(database, readModels),
    workshopRepository: new CognitionWorkshopStore(database, repository),
    canonicalDirectSignalCount: (proposal) => {
      countedSignalSpanIds = proposal.evidenceSpanIds;
      return directSignalCount;
    },
    sourceEvidence,
    dataLifecycle: {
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
    },
    modelResolver: async () => model,
    policy: { snapshot: () => null, frozen: () => null, prepared: () => undefined },
    configuration: new CognitionConfiguration(configurationStore),
    distillation: new DistillationConfiguration({
      configurationStore,
      activeModelBudgets: () => ({ inputBudgetTokens: 8_192, outputBudgetTokens: 4_096 }),
    }),
    relationCandidates: {
      relationCandidates: () => (input.withRelation ? [{ revisionId: 'target-revision-1', cognitionId: 'target-cognition-1' }] : []),
    },
    lexicalReceipts: { recordProjectionWork: () => undefined, recordRetractionBatch: () => undefined, writtenWatermark: () => 0 },
    userId: () => 'user-1',
    judgmentStandardFormation: () => ({
      p5Enabled: formationEnabled,
      judgmentStandardFormationEnabled: formationEnabled,
    }),
    evidenceWaitMaxMs: () => 30_000,
    retryPolicy: { maxAttempts: 3, delayMs: () => 0 },
    claimLeaseMs: 30_000,
  } satisfies CognitionDependencies;
  return {
    cognition: new Cognition(dependencies),
    database,
    repository,
    requests,
    refs,
    spanIds,
    sourceEvidence,
    withRelation: input.withRelation !== undefined,
    setFormationEnabled: (enabled: boolean) => {
      formationEnabled = enabled;
    },
    setAuthorMode: (mode: 'EXACT_USER' | 'ABSENT') => {
      authorMode = mode;
    },
    setDirectSignalCount: (count: number) => {
      directSignalCount = count;
    },
    countedSignalSpanIds: () => countedSignalSpanIds,
  };
}

async function extract(input: Awaited<ReturnType<typeof setup>>, callerIdempotencyKey = 'judgment-standard-extraction-1') {
  const receipt = input.cognition.submit({
    kind: 'DISTILL',
    channel: 'BROWSER',
    commandText: 'Extract my decision standard from these exact episodes.',
    callerIdempotencyKey,
    agentRegistrationId: null,
    targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: input.spanIds },
    useForEvolution: false,
    modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
  });
  if (input.withRelation) {
    const targetBasis = input.refs[2]!;
    input.repository.insertCognitionWithFirstRevision({
      cognitionId: 'target-cognition-1',
      revisionId: 'target-revision-1',
      statement: 'Prefer reversible dependency changes.',
      type: 'UserDecision',
      applicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'USER_CONFIRMED',
      createdByOperationId: receipt.operationId,
      basisSpanRefs: [{ evidenceSpanId: targetBasis.spanId, sourceRevisionId: targetBasis.revisionId, sourceId: 'source-3', ordinal: 0 }],
      createdAtMs: 2,
    });
  }
  const attemptFactsBeforeSend = input.database.get<{ count: number }>(
    'SELECT COUNT(*) AS count FROM cg_model_attempt_facts WHERE operation_id = ?',
    receipt.operationId,
  )?.count;
  const claim = input.cognition.claimDue(Date.now(), 1)[0];
  if (claim?.workId !== receipt.operationId) throw new Error('extraction operation was not claimable');
  await input.cognition.executeClaim(claim, new AbortController().signal);
  return {
    receipt,
    attemptFactsBeforeSend,
    detail: input.cognition.inspectOperation(receipt.operationId)!,
    command: input.cognition.commandView(receipt.operationId)!,
  };
}

describe('P5-02 JudgmentStandard evidence proposal', () => {
  it('refuses extraction before writing an operation when judgment-standard formation is disabled', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true, formationEnabled: false });

    expect(() =>
      fixture.cognition.submit({
        kind: 'DISTILL',
        channel: 'BROWSER',
        commandText: 'Extract my decision standard from these exact episodes.',
        callerIdempotencyKey: 'disabled-judgment-standard-extraction',
        agentRegistrationId: null,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: fixture.spanIds },
        useForEvolution: false,
        modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      }),
    ).toThrow('judgment-standard formation is disabled');
    expect(fixture.database.get('SELECT COUNT(*) AS count FROM cg_operations')).toEqual({ count: 0 });
    expect(fixture.database.get('SELECT COUNT(*) AS count FROM cg_proposals')).toEqual({ count: 0 });
  });

  it('replays an existing extraction identity after formation is disabled without creating new work', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true });
    const first = fixture.cognition.submit({
      kind: 'DISTILL',
      channel: 'BROWSER',
      commandText: 'Extract my decision standard from these exact episodes.',
      callerIdempotencyKey: 'replay-after-disabled',
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: fixture.spanIds },
      useForEvolution: false,
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
    });
    fixture.setFormationEnabled(false);

    expect(
      fixture.cognition.submit({
        kind: 'DISTILL',
        channel: 'BROWSER',
        commandText: 'Extract my decision standard from these exact episodes.',
        callerIdempotencyKey: 'replay-after-disabled',
        agentRegistrationId: null,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: fixture.spanIds },
        useForEvolution: false,
        modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
      }),
    ).toEqual({ ...first, replayed: true });
    expect(fixture.database.get('SELECT COUNT(*) AS count FROM cg_operations')).toEqual({ count: 1 });
  });

  it('uses the exact model purpose and keeps a three-episode multi-group proposal in Workshop until direct signals exist', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true });
    const { receipt, attemptFactsBeforeSend, detail, command } = await extract(fixture);

    expect(fixture.requests).toHaveLength(1);
    expect(attemptFactsBeforeSend).toBe(0);
    expect(fixture.requests[0]).toMatchObject({ modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION', allowedTypes: ['UserDecision'] });
    expect(fixture.database.get(`SELECT model_purpose FROM cg_operations WHERE operation_id = ?`, receipt.operationId)).toEqual({
      model_purpose: 'JUDGMENT_STANDARD_EXTRACTION',
    });
    expect(fixture.database.get(`SELECT model_purpose FROM cg_model_calls WHERE operation_id = ?`, receipt.operationId)).toEqual({
      model_purpose: 'JUDGMENT_STANDARD_EXTRACTION',
    });
    expect(fixture.database.get(`SELECT state FROM cg_model_attempt_facts WHERE operation_id = ?`, receipt.operationId)).toEqual({ state: 'COMPLETED' });
    expect(fixture.database.get(`SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads`)).toEqual({ count: 0 });
    expect(
      fixture.database.get(
        `SELECT decision_episode_count, provenance_group_count, group_projection_generation,
                length(source_cut_digest) AS digest_length
         FROM cg_judgment_standard_proposal_payloads`,
      ),
    ).toMatchObject({ decision_episode_count: 3, provenance_group_count: 3, digest_length: 64 });
    expect([...new SqliteCognitionPortableExportRepository(fixture.database).judgmentStandardProposals()]).toMatchObject([
      {
        basisRefs: fixture.refs.map((ref) => ({ sourceRevisionId: ref.revisionId, evidenceSpanId: ref.spanId })),
        authorEvidenceSpanId: fixture.spanIds[0],
        applicabilityEvidenceSpanIds: [fixture.spanIds[0]],
      },
    ]);
    expect(command).toMatchObject({ finalResult: 'SAVED_WITH_LIMITS', finalDetailCode: 'JUDGMENT_STANDARD_PROPOSAL_DEFERRED' });
    expect(detail.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'PROPOSAL',
          projection: expect.objectContaining({
            eligibility: 'INELIGIBLE',
            baseMaturity: 'TENTATIVE',
            reason: 'DIRECT_SIGNALS_NOT_AVAILABLE',
          }),
        }),
        expect.objectContaining({ kind: 'ADMISSION', reasonCode: 'JUDGMENT_STANDARD_DIRECT_SIGNALS_NOT_AVAILABLE' }),
      ]),
    );
    expect(() => WorkshopDetailResponseSchema.parse({ ...detail, judgmentStandard: null })).not.toThrow();
  });

  it('does not let repeated same-source evidence satisfy the structural gate', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: false });
    const { detail } = await extract(fixture);
    expect(fixture.database.get(`SELECT decision_episode_count, provenance_group_count FROM cg_judgment_standard_proposal_payloads`)).toEqual({
      decision_episode_count: 1,
      provenance_group_count: 1,
    });
    expect(detail.artifacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'ADMISSION', reasonCode: 'JUDGMENT_STANDARD_PROVENANCE_GATE_INSUFFICIENT' })]),
    );
  });

  it('projects review eligibility from the canonical signal owner only for cited proposal spans, without changing admission', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true, extraUncitedTarget: true });
    const { receipt } = await extract(fixture);
    expect(fixture.countedSignalSpanIds()).toEqual(fixture.spanIds.slice(0, 3));
    fixture.setDirectSignalCount(2);
    const detail = fixture.cognition.inspectOperation(receipt.operationId)!;
    expect(detail.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'PROPOSAL', projection: expect.objectContaining({ eligibility: 'ELIGIBLE' }) }),
        expect.objectContaining({ kind: 'ADMISSION', reasonCode: 'JUDGMENT_STANDARD_DIRECT_SIGNALS_NOT_AVAILABLE' }),
      ]),
    );
    expect(fixture.database.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
  });

  it('exports only the exact evidence refs cited by the proposal, not every model input ref', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true, extraUncitedTarget: true });
    await extract(fixture);

    expect([...new SqliteCognitionPortableExportRepository(fixture.database).judgmentStandardProposals()]).toMatchObject([
      {
        basisRefs: fixture.refs.slice(0, 3).map((ref) => ({ sourceRevisionId: ref.revisionId, evidenceSpanId: ref.spanId })),
      },
    ]);
  });

  it('does not collapse proposals whose typed author edge differs', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true });
    await extract(fixture, 'judgment-standard-extraction-author-present');
    fixture.setAuthorMode('ABSENT');
    await extract(fixture, 'judgment-standard-extraction-author-absent');

    expect(fixture.database.get(`SELECT COUNT(*) AS count FROM cg_proposals`)).toEqual({ count: 2 });
    expect(
      fixture.database.all(
        `SELECT author_evidence_span_id
         FROM cg_judgment_standard_proposal_payloads
         ORDER BY author_evidence_span_id IS NULL, author_evidence_span_id`,
      ),
    ).toEqual([{ author_evidence_span_id: fixture.spanIds[0] }, { author_evidence_span_id: null }]);
  });

  it('keeps a structurally valid external-document proposal reviewable when the exact USER norm basis is absent', async () => {
    const fixture = await setup({ author: 'ABSENT', independent: true, evidenceKind: 'DOCUMENT' });
    const { detail } = await extract(fixture);
    expect(fixture.database.get(`SELECT decision_episode_count, provenance_group_count FROM cg_judgment_standard_proposal_payloads`)).toEqual({
      decision_episode_count: 1,
      provenance_group_count: 0,
    });
    expect(detail.artifacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'ADMISSION', reasonCode: 'JUDGMENT_STANDARD_NO_EXACT_USER_NORM' })]),
    );
    expect(fixture.database.get(`SELECT COUNT(*) AS count FROM cg_cognitions`)).toEqual({ count: 0 });
  });

  it('invalidates a deferred proposal and its relation when a cited source is deleted without an affected current cognition', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true, withRelation: 'REFINES' });
    const { receipt } = await extract(fixture);
    expect(fixture.cognition.inspectOperation(receipt.operationId)!.artifacts.some((artifact) => artifact.kind === 'PROPOSAL')).toBe(true);
    fixture.cognition.retractExclusiveSourceCognitions({
      operationId: 'source-delete-operation-1',
      sourceId: 'source-1',
      items: [],
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      inputDigest: 'd'.repeat(64),
      createdAtMs: 10,
    });
    fixture.sourceEvidence.markSourceDeletePending('source-1', 1);

    const proposal = fixture.cognition.inspectOperation(receipt.operationId)!.artifacts.find((artifact) => artifact.kind === 'PROPOSAL');
    expect(proposal).toMatchObject({
      kind: 'PROPOSAL',
      judgmentStandard: { evidenceEligible: false },
      projection: { eligibility: 'INELIGIBLE', reason: 'NO_USER_NORM_BASIS' },
    });
    expect(fixture.database.get(`SELECT state, decision_reason_code FROM cg_relation_candidates`)).toEqual({
      state: 'REJECTED',
      decision_reason_code: 'SOURCE_EVIDENCE_DELETED',
    });
  });

  it('derives a challenged proposal from its live relation and drops the overlay after source deletion', async () => {
    const fixture = await setup({ author: 'EXACT_USER', independent: true, withRelation: 'CONTRADICTS' });
    const { receipt, detail } = await extract(fixture);
    expect(detail.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'PROPOSAL',
          projection: expect.objectContaining({ contested: true }),
        }),
      ]),
    );
    fixture.cognition.retractExclusiveSourceCognitions({
      operationId: 'source-delete-operation-challenge',
      sourceId: 'source-1',
      items: [],
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      inputDigest: 'd'.repeat(64),
      createdAtMs: 10,
    });
    fixture.sourceEvidence.markSourceDeletePending('source-1', 1);
    expect(fixture.cognition.inspectOperation(receipt.operationId)!.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'PROPOSAL',
          projection: expect.objectContaining({ contested: false, eligibility: 'INELIGIBLE' }),
        }),
      ]),
    );
  });
});
