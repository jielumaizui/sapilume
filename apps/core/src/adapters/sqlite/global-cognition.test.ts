import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { CognitionAdmissionPolicy } from '../../modules/cognition/cognition-admission-policy.js';
import type { CognitionDependencies } from '../../modules/cognition/cognition-dependencies.js';
import {
  COGNITION_TYPES,
  type ApplicabilityProfile,
} from '../../modules/cognition/cognition-model-port.js';
import {
  isStrictApplicabilityNarrowing,
} from '../../modules/cognition/cognition-relation-policy.js';
import type {
  AdmittedInterpretation,
  CognitionOrchestrationOwnerPort,
} from '../../modules/cognition/cognition-orchestration-internals.js';
import type { CognitionSourceProvenancePolicy } from '../../modules/cognition/cognition-source-provenance-policy.js';
import { digestOfStatement } from '../../modules/cognition/cognition-orchestration-internals.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { runMigrations } from './migrations.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const broadApplicability: ApplicabilityProfile = {
  summary: 'all coding work',
  activities: ['coding', 'review'],
  objects: [],
  toolsTechnologies: [],
  environments: [],
  audiences: [],
};

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function setup(): {
  database: SqliteDatabase;
  repository: SqliteCognitionRepository;
} {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-cognition-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(
    `INSERT INTO se_sources
       (source_id, user_id, source_kind, stable_origin_key, source_generation,
        lifecycle_state, created_at_ms)
     VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
    Buffer.from('source-origin'),
  );
  database.run(
    `INSERT INTO se_source_revisions
       (source_revision_id, source_id, revision_seq, revision_kind, completeness,
        permission_generation_observed, deletion_generation_observed, committed_at_ms)
     VALUES ('source-revision-1', 'source-1', 1, 'FILE_IMPORTED', 'COMPLETE', 0, 0, 1)`,
  );
  database.run(
    `INSERT INTO se_evidence
       (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
     VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, 1)`,
  );
  database.run(
    `INSERT INTO se_evidence_spans
       (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, created_at_ms)
     VALUES ('span-1', 'evidence-1', 0, 4, ?, 1)`,
    createHash('sha256').update('test').digest('hex'),
  );
  const repository = new SqliteCognitionRepository(database, new ReadModelStore(database));
  repository.insertTrigger({
    triggerId: 'trigger-1',
    kind: 'EXPLICIT_COMMAND',
    sourceRevisionId: 'source-revision-1',
    observedDeletionGeneration: 0,
    processorVersion: 'global-cognition-test-v1',
    priority: 1,
    createdAtMs: 1,
    subjectKey: null,
  });
  repository.insertOperation({
    operationId: 'operation-1',
    triggerId: 'trigger-1',
    state: 'applying',
    inputDigest: 'input-digest',
    permissionSnapshot: null,
    interpretationRounds: 1,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: 'claim-1',
    claimedAtMs: 1,
    leaseUntilMs: 10,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    terminalAtMs: null,
  });
  return { database, repository };
}

function sourceDeletionSnapshot(
  repository: SqliteCognitionRepository,
  sourceRevisionIds: readonly string[],
) {
  const candidates = repository.countExclusiveSourceDeletionCandidates(sourceRevisionIds);
  if (candidates.overflow) return { watermark: candidates.watermark, overflow: true, items: [] } as const;
  const snapshot = repository.materializeExclusiveSourceDeletionSnapshot({
    sourceRevisionIds,
    expectedWatermark: candidates.watermark,
    expectedCount: candidates.count,
  });
  if (snapshot === null) throw new Error('test snapshot drifted without a concurrent writer');
  return snapshot;
}

function insertFinalRevision(
  repository: SqliteCognitionRepository,
  cognitionId: string,
  revisionId: string,
  type: (typeof COGNITION_TYPES)[number],
): void {
  repository.insertCognitionWithFirstRevision({
    cognitionId,
    revisionId,
    statement: `${type} statement`,
    type,
    applicability: broadApplicability,
    allowedInfluence: ['RETRIEVAL'],
    temporalValidity: { kind: 'STANDING' },
    uncertainty: 0.1,
    assertion: 'AUTO_DERIVED',
    createdByOperationId: 'operation-1',
    basisSpanRefs: [{
      evidenceSpanId: 'span-1',
      sourceRevisionId: 'source-revision-1',
      sourceId: 'source-1',
      ordinal: 0,
    }],
    createdAtMs: 2,
  });
}

describe('global Cognition owner and schema', () => {
  it('advances the owner watermark once per committed head mutation', () => {
    const { repository } = setup();
    expect(repository.cognitionHeadIdentity()).toEqual({
      watermark: 0,
      currentHeadDigest: createHash('sha256').digest('hex'),
      activeHeadCount: 0,
    });
    insertFinalRevision(repository, 'watermark-cognition', 'watermark-r1', 'WorldClaim');
    expect(repository.cognitionHeadIdentity().watermark).toBe(1);
    const firstHead = repository.cognitionHeadIdentity();
    expect(firstHead).toMatchObject({ watermark: 1, activeHeadCount: 1 });
    expect(firstHead.currentHeadDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(firstHead.currentHeadDigest).not.toBe(createHash('sha256').digest('hex'));

    repository.insertRevisionSuccessor({
      revisionId: 'watermark-r2',
      cognitionId: 'watermark-cognition',
      revisionNo: 2,
      statement: 'revised statement',
      type: 'WorldClaim',
      applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'watermark-r1',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [{
        evidenceSpanId: 'span-1',
        sourceRevisionId: 'source-revision-1',
        ordinal: 0,
      }],
      createdAtMs: 3,
    });
    expect(repository.cognitionHeadIdentity().watermark).toBe(1);
    expect(repository.compareAndSwapHead(
      'watermark-cognition',
      'not-the-current-head',
      'watermark-r2',
    )).toBe(false);
    expect(repository.cognitionHeadIdentity()).toEqual(firstHead);
    expect(repository.compareAndSwapHead(
      'watermark-cognition',
      'watermark-r1',
      'watermark-r2',
    )).toBe(true);
    const secondHead = repository.cognitionHeadIdentity();
    expect(secondHead).toMatchObject({ watermark: 2, activeHeadCount: 1 });
    expect(secondHead.currentHeadDigest).not.toBe(firstHead.currentHeadDigest);
  });

  it('persists an explicit resolved target with an empty context window', () => {
    const { database, repository } = setup();
    repository.updateTriggerTargetRefs(
      'trigger-1',
      'source-revision-1',
      [{
        evidenceSpanId: 'span-1',
        sourceRevisionId: 'source-revision-1',
        sourceId: 'source-1',
      }],
      [],
      0,
    );

    expect(database.get(
      `SELECT target_span_refs_json AS targetRefs, context_span_refs_json AS contextRefs
       FROM cg_triggers WHERE trigger_id = 'trigger-1'`,
    )).toEqual({
      targetRefs: JSON.stringify([{
        evidenceSpanId: 'span-1',
        sourceRevisionId: 'source-revision-1',
        sourceId: 'source-1',
      }]),
      contextRefs: '[]',
    });
  });

  it('admits exactly six final types and keeps ProcedureHypothesis out of final truth', () => {
    const { database, repository } = setup();
    COGNITION_TYPES.forEach((type, index) => {
      insertFinalRevision(repository, `cognition-${index}`, `revision-${index}`, type);
    });
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_revisions')?.count)
      .toBe(6);

    database.run(
      `INSERT INTO cg_cognitions VALUES ('procedure-cognition', NULL, 'ACTIVE', 3)`,
    );
    expect(() => database.run(
      `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
          applicability_json, allowed_influence_json, temporal_validity, uncertainty,
          assertion_status, created_by_operation_id, lifecycle_state, created_at_ms)
       VALUES ('procedure-revision', 'procedure-cognition', 1, 'draft procedure',
         'ProcedureHypothesis', ?, '["EVOLUTION_INPUT"]', 'STANDING', 0.2,
         'AUTO_DERIVED', 'operation-1', 'ACTIVE', 3)`,
      JSON.stringify(broadApplicability),
    )).toThrow();
  });

  it('persists ProcedureHypothesis as one DEFERRED Workshop proposal and decision only', () => {
    const { database, repository } = setup();
    const operation = repository.getOperation('operation-1');
    expect(operation).not.toBeNull();
    const policy = new CognitionAdmissionPolicy(
      { repository } as unknown as CognitionDependencies,
      {} as CognitionOrchestrationOwnerPort,
      {} as CognitionSourceProvenancePolicy,
    );
    const candidate: AdmittedInterpretation = {
      interpretation: {
        interpretationId: 'interpretation-1',
        operationId: 'operation-1',
        modelCallId: 'model-call-1',
        roundNo: 1,
        statement: 'Try a two-pass review process',
        proposedType: 'ProcedureHypothesis',
        applicability: broadApplicability,
        proposedAllowedInfluence: ['EVOLUTION_INPUT'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.2,
        assertionStatus: 'AUTO_DERIVED',
        rationaleSummary: 'candidate procedure',
        targetSpanIds: ['span-1'],
        sourceRevisionIds: ['source-revision-1'],
        relationKind: null,
        relationRevisionId: null,
        createdAtMs: 2,
      },
      citedSpanIds: ['span-1'],
      citedRevisionIds: ['source-revision-1'],
      influence: ['EVOLUTION_INPUT'],
    };
    policy.deferWorkshopProposal(operation!, candidate, 2);
    policy.deferWorkshopProposal(operation!, candidate, 3);

    expect(database.get('SELECT disposition, cognition_id, statement_digest FROM cg_proposals'))
      .toEqual({
        disposition: 'DEFERRED',
        cognition_id: null,
        statement_digest: digestOfStatement(candidate.interpretation.statement),
      });
    expect(database.all('SELECT decision FROM cg_admission_decisions ORDER BY created_at_ms'))
      .toEqual([{ decision: 'DEFERRED' }, { decision: 'DUPLICATE' }]);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_cognitions')?.count)
      .toBe(0);
  });

  it('canonicalizes symmetric relations and rejects their reverse duplicate', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-a', 'revision-a', 'WorldClaim');
    insertFinalRevision(repository, 'cognition-b', 'revision-b', 'WorldClaim');
    database.run(
      `INSERT INTO cg_proposals
         (proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest,
          cognition_type, applicability_json, allowed_influence_json, temporal_validity,
          uncertainty, assertion_status, disposition, cognition_id, created_at_ms)
       VALUES ('proposal-1', 'identity-1', 'operation-1', 'claim', 'digest', 'WorldClaim',
         ?, '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED', 'COMMITTED', 'cognition-a', 3)`,
      JSON.stringify(broadApplicability),
    );
    database.run(
      `INSERT INTO cg_admission_decisions
         (admission_decision_id, operation_id, proposal_id, decision, reason_code,
          result_cognition_id, result_revision_id, created_at_ms)
       VALUES ('decision-1', 'operation-1', 'proposal-1', 'ACCEPT', 'TEST',
         'cognition-a', 'revision-a', 3)`,
    );
    repository.insertSemanticRelation({
      relationId: 'relation-1',
      fromRevisionId: 'revision-b',
      toRevisionId: 'revision-a',
      relation: 'CONTRADICTS',
      admissionDecisionId: 'decision-1',
      createdByOperationId: 'operation-1',
      createdAtMs: 3,
    });
    expect(database.get('SELECT from_revision_id, to_revision_id FROM cg_relations')).toEqual({
      from_revision_id: 'revision-a',
      to_revision_id: 'revision-b',
    });
    expect(() => repository.insertSemanticRelation({
      relationId: 'relation-2',
      fromRevisionId: 'revision-a',
      toRevisionId: 'revision-b',
      relation: 'CONTRADICTS',
      admissionDecisionId: 'decision-1',
      createdByOperationId: 'operation-1',
      createdAtMs: 4,
    })).toThrow();
  });

  it('selects only exclusive BASIS heads and retracts the frozen set in batches', () => {
    const { database, repository } = setup();
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-2', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-origin-2'),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('source-revision-2', 'source-2', 1, 'FILE_IMPORTED', 'COMPLETE', 0, 0, 1)`,
    );
    database.run(
      `INSERT INTO se_evidence
         (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
       VALUES ('evidence-2', 'source-revision-2', 'DOCUMENT', 0, 1)`,
    );
    database.run(
      `INSERT INTO se_evidence_spans
         (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, created_at_ms)
       VALUES ('span-2', 'evidence-2', 0, 4, ?, 1)`,
      createHash('sha256').update('test').digest('hex'),
    );
    insertFinalRevision(repository, 'exclusive', 'exclusive-r1', 'WorldClaim');
    insertFinalRevision(repository, 'mixed', 'mixed-r1', 'WorldClaim');
    database.run(
      `INSERT INTO se_evidence_spans
         (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, created_at_ms)
       VALUES ('span-1-second', 'evidence-1', 1, 4, ?, 1)`,
      createHash('sha256').update('est').digest('hex'),
    );
    database.run(
      `INSERT INTO cg_revision_evidence
         (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
       VALUES ('exclusive-r1', 'span-1-second', 'source-revision-1', 'BASIS', 1)`,
    );
    database.run(
      `INSERT INTO cg_revision_evidence
         (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
       VALUES ('mixed-r1', 'span-2', 'source-revision-2', 'BASIS', 1)`,
    );

    const canonicalStatement = '界'.repeat(1_365);
    database.run(
      `UPDATE cg_revisions SET statement = ? WHERE cognitive_revision_id = 'exclusive-r1'`,
      canonicalStatement,
    );

    const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    expect(snapshot.items).toEqual([expect.objectContaining({
      cognitionId: 'exclusive',
      currentRevisionId: 'exclusive-r1',
      cognitionType: 'WorldClaim',
      basisCount: 2,
    })]);
    expect(Buffer.byteLength(snapshot.items[0]!.statementExcerpt, 'utf8')).toBeLessThanOrEqual(512);
    expect(snapshot.items[0]).not.toHaveProperty('head');
    expect(snapshot.items[0]).not.toHaveProperty('evidenceRefs');

    repository.insertTrigger({
      triggerId: 'cascade-trigger',
      kind: 'USER_REVISION',
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      processorVersion: 'global-source-cascade-v1',
      priority: 100,
      createdAtMs: 4,
    });
    repository.insertOperation({
      operationId: 'cascade-operation',
      triggerId: 'cascade-trigger',
      state: 'completed',
      inputDigest: 'sha256:test',
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: 4,
      updatedAtMs: 4,
      terminalAtMs: 4,
    });
    repository.retractExclusiveSourceCognitions({
      operationId: 'cascade-operation',
      items: snapshot.items,
      createdAtMs: 4,
    });

    expect(database.get(
      `SELECT cognition.lifecycle_state, cognition.current_revision_id, revision.statement
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.cognition_id = 'exclusive'`,
    )).toMatchObject({ lifecycle_state: 'WITHDRAWN', statement: canonicalStatement });
    expect(database.get(
      `SELECT lifecycle_state, current_revision_id FROM cg_cognitions WHERE cognition_id = 'mixed'`,
    )).toEqual({ lifecycle_state: 'ACTIVE', current_revision_id: 'mixed-r1' });
    expect(database.get(
      `SELECT relation FROM cg_revision_parents WHERE parent_revision_id = 'exclusive-r1'`,
    )).toEqual({ relation: 'RETRACTS' });
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_revision_evidence
       WHERE cognitive_revision_id <> 'exclusive-r1'
         AND cognitive_revision_id IN (
           SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = 'exclusive'
         )`,
    )?.count).toBe(2);
  });

  it('retracts a multi-batch cascade atomically from canonical heads', () => {
    const { database, repository } = setup();
    database.exec(`
      WITH RECURSIVE seq(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM seq WHERE value < 1001
      )
      INSERT INTO cg_cognitions (cognition_id, lifecycle_state, current_revision_id, created_at_ms)
      SELECT 'batch-cognition-' || value, 'ACTIVE', NULL, 3 FROM seq;

      WITH RECURSIVE seq(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM seq WHERE value < 1001
      )
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
        applicability_json, allowed_influence_json, temporal_validity, uncertainty,
        assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
      )
      SELECT 'batch-revision-' || value, 'batch-cognition-' || value, 1,
             'canonical statement ' || value, 'WorldClaim',
             '{"summary":"batch","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
             '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED', 'operation-1', 'ACTIVE', 3
      FROM seq;

      WITH RECURSIVE seq(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM seq WHERE value < 1001
      )
      INSERT INTO cg_revision_evidence (
        cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
      )
      SELECT 'batch-revision-' || value, 'span-1', 'source-revision-1', 'BASIS', 0 FROM seq;

      UPDATE cg_cognitions
      SET current_revision_id = 'batch-revision-' || substr(cognition_id, length('batch-cognition-') + 1)
      WHERE cognition_id LIKE 'batch-cognition-%';
    `);
    const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    const items = snapshot.items.filter(({ cognitionId }) => cognitionId.startsWith('batch-cognition-'));
    expect(items).toHaveLength(1_001);
    const watermarkBeforeRetraction = repository.cognitionHeadIdentity().watermark;

    repository.insertTrigger({
      triggerId: 'batch-cascade-trigger', kind: 'USER_REVISION', sourceRevisionId: null,
      observedDeletionGeneration: 0, processorVersion: 'global-source-cascade-v1',
      priority: 100, createdAtMs: 4,
    });
    repository.insertOperation({
      operationId: 'batch-cascade-operation', triggerId: 'batch-cascade-trigger', state: 'completed',
      inputDigest: 'sha256:batch', permissionSnapshot: null, interpretationRounds: 0,
      retryCount: 0, nextRunAtMs: null, waitingDeadlineMs: null, lastErrorCode: null,
      claimToken: null, claimedAtMs: null, leaseUntilMs: null, resultRevisionId: null,
      failureCode: null, createdAtMs: 4, updatedAtMs: 4, terminalAtMs: 4,
    });
    repository.retractExclusiveSourceCognitions({
      operationId: 'batch-cascade-operation', items, createdAtMs: 4,
    });

    expect(repository.cognitionHeadIdentity().watermark).toBe(watermarkBeforeRetraction + 1);
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_cognitions
       WHERE cognition_id LIKE 'batch-cognition-%' AND lifecycle_state = 'WITHDRAWN'`,
    )?.count).toBe(1_001);
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_revision_parents
       WHERE cognitive_revision_id IN (
         SELECT current_revision_id FROM cg_cognitions WHERE cognition_id LIKE 'batch-cognition-%'
       )`,
    )?.count).toBe(1_001);
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_revision_evidence
       WHERE cognitive_revision_id IN (
         SELECT current_revision_id FROM cg_cognitions WHERE cognition_id LIKE 'batch-cognition-%'
       )`,
    )?.count).toBe(1_001);
  });

  it('accepts NARROWS only for a strict typed applicability subset', () => {
    expect(isStrictApplicabilityNarrowing(
      { ...broadApplicability, activities: ['coding'] },
      broadApplicability,
    )).toBe(true);
    expect(isStrictApplicabilityNarrowing(broadApplicability, broadApplicability)).toBe(false);
    expect(isStrictApplicabilityNarrowing(
      { ...broadApplicability, activities: ['deploy'] },
      broadApplicability,
    )).toBe(false);
    expect(isStrictApplicabilityNarrowing(
      { ...broadApplicability, activities: [] },
      broadApplicability,
    )).toBe(false);
  });
});
