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
