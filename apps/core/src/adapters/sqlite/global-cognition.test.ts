import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { CognitionAdmissionPolicy } from '../../modules/cognition/cognition-admission-policy.js';
import {
  CognitionOrganization,
  CognitionOrganizationCursorInvalid,
} from '../../modules/cognition/cognition-organization.js';
import {
  CognitionOrganizationConflict,
  CognitionOrganizationInvalid,
} from '../../modules/cognition/cognition-organization-contract.js';
import type { CognitionDependencies } from '../../modules/cognition/cognition-dependencies.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  COGNITION_RELATION_TYPES,
  COGNITION_TYPES,
  type ApplicabilityProfile,
} from '../../modules/cognition/cognition-domain-contract.js';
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
import { CognitionOrganizationStore } from './cognition-organization-store.js';
import { CognitionWorkshopStore } from './cognition-workshop-store.js';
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
  organizationRepository: CognitionOrganizationStore;
  workshopRepository: CognitionWorkshopStore;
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
    `INSERT INTO se_content_objects
       (content_id, sha256, byte_length, payload, created_at_ms)
     VALUES ('content-1', ?, 4, ?, 1)`,
    createHash('sha256').update('test').digest('hex'),
    Buffer.from('test'),
  );
  database.run(
    `INSERT INTO se_source_revisions
       (source_revision_id, source_id, revision_seq, revision_kind, completeness,
        content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
     VALUES ('source-revision-1', 'source-1', 1, 'FILE_IMPORTED', 'COMPLETE',
             'content-1', 0, 0, 1)`,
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
  const readModels = new ReadModelStore(database);
  const repository = new SqliteCognitionRepository(database, readModels);
  const organizationRepository = new CognitionOrganizationStore(database, readModels);
  const workshopRepository = new CognitionWorkshopStore(database, repository);
  repository.insertTrigger({
    triggerId: 'trigger-1',
    kind: 'EXPLICIT_COMMAND',
    sourceRevisionId: 'source-revision-1',
    observedDeletionGeneration: 0,
    processorVersion: 'global-cognition-test-v1',
    priority: 1,
    createdAtMs: 1,
    requestIdFingerprint: null,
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
  return { database, repository, organizationRepository, workshopRepository };
}

function contextWatermark(database: SqliteDatabase): number {
  return database.get<{ context_watermark: number }>(
    'SELECT context_watermark FROM cg_owner_state WHERE owner_id = 1',
  )!.context_watermark;
}

function sourceDeletionSnapshot(
  repository: SqliteCognitionRepository,
  sourceRevisionIds: readonly string[],
) {
  let watermark: number | null = null;
  let afterRevisionId: string | null = null;
  let count = 0;
  for (;;) {
    const page = repository.scanExclusiveSourceDeletionCandidates({
      sourceRevisionIds,
      afterRevisionId,
      limit: 64,
    });
    watermark ??= page.watermark;
    if (page.watermark !== watermark) throw new Error('test snapshot drifted during candidate scan');
    count += page.exclusiveCount;
    if (page.nextRevisionId === null) break;
    afterRevisionId = page.nextRevisionId;
  }
  const snapshot = repository.materializeExclusiveSourceDeletionSnapshot({
    sourceRevisionIds,
    expectedWatermark: watermark!,
    expectedCount: count,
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
  it('admits only one non-terminal direct command per cognition target', () => {
    const { repository } = setup();
    insertFinalRevision(repository, 'target-cognition', 'target-r1', 'UserDirective');
    const command = (commandId: string, operationId: string) => ({
      commandId,
      operationId,
      channel: 'BROWSER' as const,
      kind: 'CORRECT' as const,
      commandText: 'correct this',
      callerIdempotencyKey: commandId,
      agentRegistrationId: null,
      targetHint: {
        kind: 'COGNITION_ID' as const,
        cognitionId: 'target-cognition',
        expectedRevisionId: 'target-r1',
      },
      targetCognitionId: 'target-cognition',
      finalResult: null,
      finalCognitionId: null,
      finalDetailCode: null,
      notificationDeliveredAtMs: null,
      createdAtMs: 3,
      finalizedAtMs: null,
    });
    repository.insertExplicitCommand(command('command-1', 'operation-1'));
    expect(repository.findActiveCommandByTarget('target-cognition')?.commandId).toBe('command-1');
    repository.insertTrigger({
      triggerId: 'trigger-2', kind: 'EXPLICIT_COMMAND', sourceRevisionId: null,
      observedDeletionGeneration: 0, processorVersion: 'test', priority: 1,
      createdAtMs: 4, requestIdFingerprint: null, subjectKey: null,
    });
    repository.insertOperation({
      operationId: 'operation-2', triggerId: 'trigger-2', state: 'received',
      inputDigest: 'second', permissionSnapshot: null, interpretationRounds: 0,
      retryCount: 0, nextRunAtMs: 4, waitingDeadlineMs: null, lastErrorCode: null,
      claimToken: null, claimedAtMs: null, leaseUntilMs: null, resultRevisionId: null,
      failureCode: null, createdAtMs: 4, updatedAtMs: 4, terminalAtMs: null,
    });
    expect(() => repository.insertExplicitCommand(command('command-2', 'operation-2')))
      .toThrow(/UNIQUE constraint failed/u);
    expect(repository.finalizeCommand('command-1', {
      finalResult: 'NO_CHANGE', finalCognitionId: 'target-cognition',
      finalDetailCode: null, finalizedAtMs: 5,
    })).toBe(true);
    expect(() => repository.insertExplicitCommand(command('command-2', 'operation-2'))).not.toThrow();
  });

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
    database.run(
      `UPDATE cg_triggers SET source_id = NULL, source_revision_id = NULL
       WHERE trigger_id = 'trigger-1'`,
    );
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
      `SELECT source_id AS sourceId, target_span_refs_json AS targetRefs,
              context_span_refs_json AS contextRefs
       FROM cg_triggers WHERE trigger_id = 'trigger-1'`,
    )).toEqual({
      sourceId: 'source-1',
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
      `INSERT INTO cg_cognitions (
         cognition_id, current_revision_id, lifecycle_state, created_at_ms
       ) VALUES ('procedure-cognition', NULL, 'ACTIVE', 3)`,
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
        relationConfidence: null,
        relationExplanation: null,
        createdAtMs: 2,
      },
      citedSpanIds: ['span-1'],
      citedRevisionIds: ['source-revision-1'],
      influence: ['EVOLUTION_INPUT'],
    };
    repository.insertModelCall({
      modelCallId: 'model-call-1',
      operationId: 'operation-1',
      roundNo: 1,
      httpAttempts: 1,
      repairUsed: 0,
      latencyMs: 10,
      status: 'SUCCEEDED',
      errorCode: null,
      modelRole: 'INTERPRETATION',
      modelProfileFingerprint: null,
      inputTokenCount: null,
      outputTokenCount: null,
      costMicrounits: null,
      createdAtMs: 2,
    });
    repository.insertInterpretation(candidate.interpretation);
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

    insertFinalRevision(repository, 'committed-cognition', 'committed-revision', 'OperationalLearning');
    const operationReceiptCount = (projectionKind: 'WORKSHOP' | 'GARDEN') =>
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM app_projection_work_receipts
         WHERE projection_kind = ? AND owner_kind = 'OPERATION'
           AND owner_object_id = 'operation-1'`,
        projectionKind,
      )!.count;
    const workshopBeforeCommit = operationReceiptCount('WORKSHOP');
    const gardenBeforeCommit = operationReceiptCount('GARDEN');

    expect(repository.commitExistingProposal(
      database.get<{ proposal_id: string }>('SELECT proposal_id FROM cg_proposals')!.proposal_id,
      'committed-cognition',
      4,
    )).toBe(true);
    expect(database.get('SELECT disposition, cognition_id FROM cg_proposals')).toEqual({
      disposition: 'COMMITTED',
      cognition_id: 'committed-cognition',
    });
    expect(operationReceiptCount('WORKSHOP')).toBe(workshopBeforeCommit + 1);
    expect(operationReceiptCount('GARDEN')).toBe(gardenBeforeCommit + 1);
  });

  it('paginates Workshop artifacts by stable keyset without gaps or duplicates', () => {
    const { repository, workshopRepository } = setup();
    for (let index = 1; index <= 17; index += 1) {
      repository.insertModelCall({
        modelCallId: `model-call-${String(index).padStart(2, '0')}`,
        operationId: 'operation-1',
        roundNo: index,
        httpAttempts: 1,
        repairUsed: 0,
        latencyMs: index,
        status: 'SUCCEEDED',
        errorCode: null,
        modelRole: 'INTERPRETATION',
        modelProfileFingerprint: 'f'.repeat(64),
        inputTokenCount: index,
        outputTokenCount: index,
        costMicrounits: null,
        createdAtMs: index,
      });
    }
    repository.insertInterpretation({
      interpretationId: 'interpretation-01',
      operationId: 'operation-1',
      modelCallId: 'model-call-02',
      roundNo: 2,
      statement: 'Workshop pagination interpretation',
      proposedType: 'ProcedureHypothesis',
      applicability: broadApplicability,
      proposedAllowedInfluence: ['EVOLUTION_INPUT'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.2,
      assertionStatus: 'AUTO_DERIVED',
      rationaleSummary: 'same timestamp as its model call',
      targetSpanIds: ['span-1'],
      sourceRevisionIds: ['source-revision-1'],
      relationKind: null,
      relationRevisionId: null,
      relationConfidence: null,
      relationExplanation: null,
      createdAtMs: 2,
    });
    repository.insertProposal({
      proposalId: 'proposal-01',
      proposalIdentity: 'proposal-identity-01',
      operationId: 'operation-1',
      interpretationId: 'interpretation-01',
      canonicalStatement: 'Workshop pagination proposal',
      statementDigest: digestOfStatement('Workshop pagination proposal'),
      type: 'ProcedureHypothesis',
      applicability: broadApplicability,
      effectiveAllowedInfluence: ['EVOLUTION_INPUT'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.2,
      assertionStatus: 'AUTO_DERIVED',
      disposition: 'DEFERRED',
      cognitionId: null,
      createdAtMs: 2,
    });
    insertFinalRevision(repository, 'pagination-target', 'pagination-target-r1', 'WorldClaim');
    repository.insertRelationCandidate({
      candidateId: 'candidate-01',
      interpretationId: 'interpretation-01',
      operationId: 'operation-1',
      fromProposalId: 'proposal-01',
      fromCognitionId: null,
      fromRevisionId: null,
      toRevisionId: 'pagination-target-r1',
      relationType: 'SUPPORTS',
      confidence: 0.8,
      explanation: null,
      state: 'PROPOSED',
      decisionReasonCode: null,
      createdAtMs: 2,
    });
    repository.insertAdmissionDecision({
      admissionDecisionId: 'admission-01',
      operationId: 'operation-1',
      proposalId: 'proposal-01',
      decision: 'DEFERRED',
      reasonCode: 'WORKSHOP_REVIEW_REQUIRED',
      explanation: null,
      resultCognitionId: null,
      resultRevisionId: null,
      createdAtMs: 2,
    });
    const artifactIds: string[] = [];
    let cursor = null;
    let appendedDuringPagination = false;
    do {
      const process = workshopRepository.readWorkshopProcess('operation-1', cursor, 2);
      expect(process).not.toBeNull();
      artifactIds.push(...process!.artifacts.map((artifact) => {
        switch (artifact.kind) {
          case 'MODEL_CALL': return artifact.record.modelCallId;
          case 'INTERPRETATION': return artifact.record.interpretationId;
          case 'PROPOSAL': return artifact.record.proposalId;
          case 'RELATION_CANDIDATE': return artifact.record.candidateId;
          case 'ADMISSION': return artifact.record.admissionId;
        }
      }));
      const proposal = process!.artifacts.find((artifact) => artifact.kind === 'PROPOSAL');
      if (proposal?.kind === 'PROPOSAL') {
        expect(proposal.record.evidenceSpans).toEqual([
          { evidenceSpanId: 'span-1', sourceId: 'source-1' },
        ]);
      }
      cursor = process!.nextCursor;
      if (cursor !== null && !appendedDuringPagination) {
        appendedDuringPagination = true;
        repository.insertModelCall({
          modelCallId: 'model-call-00',
          operationId: 'operation-1',
          roundNo: 1,
          httpAttempts: 1,
          repairUsed: 0,
          latencyMs: 1,
          status: 'SUCCEEDED',
          errorCode: null,
          modelRole: 'INTERPRETATION',
          modelProfileFingerprint: 'f'.repeat(64),
          inputTokenCount: 1,
          outputTokenCount: 1,
          costMicrounits: null,
          createdAtMs: 1,
        });
      }
    } while (cursor !== null);

    const expectedIds = Array.from(
      { length: 17 },
      (_, index) => `model-call-${String(index + 1).padStart(2, '0')}`,
    );
    expectedIds.splice(
      2,
      0,
      'interpretation-01',
      'proposal-01',
      'candidate-01',
      'admission-01',
    );
    expect(artifactIds).toEqual(expectedIds);
    expect(new Set(artifactIds).size).toBe(21);
    expect(artifactIds).not.toContain('model-call-00');
    expect(workshopRepository.readWorkshopProcess('operation-1', null, 2)?.artifacts.map(
      (artifact) => artifact.kind === 'MODEL_CALL' ? artifact.record.modelCallId : artifact.kind,
    )).toEqual(['model-call-00', 'model-call-01']);
    expect(() => workshopRepository.readWorkshopProcess('operation-1', null, 101)).toThrow();
  });

  it('persists exactly seven accepted relation types and canonicalizes symmetric pairs', () => {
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
    COGNITION_RELATION_TYPES.forEach((relation, index) => repository.insertSemanticRelation({
      relationId: `relation-${index}`,
      fromRevisionId: 'revision-b',
      toRevisionId: 'revision-a',
      relation,
      explanation: `explanation-${relation}`,
      admissionDecisionId: 'decision-1',
      createdByOperationId: 'operation-1',
      createdAtMs: 3,
    }));
    expect(database.all(
      'SELECT relation_type FROM cg_relations ORDER BY relation_type',
    ).map((row) => (row as { relation_type: string }).relation_type).sort())
      .toEqual([...COGNITION_RELATION_TYPES].sort());
    expect(database.all(
      `SELECT relation_type, from_revision_id, to_revision_id FROM cg_relations
       WHERE relation_type IN ('CONTRADICTS', 'RELATED') ORDER BY relation_type`,
    )).toEqual([
      { relation_type: 'CONTRADICTS', from_revision_id: 'revision-a', to_revision_id: 'revision-b' },
      { relation_type: 'RELATED', from_revision_id: 'revision-a', to_revision_id: 'revision-b' },
    ]);
    expect(() => repository.insertSemanticRelation({
      relationId: 'relation-reverse-duplicate',
      fromRevisionId: 'revision-a',
      toRevisionId: 'revision-b',
      relation: 'CONTRADICTS',
      explanation: null,
      admissionDecisionId: 'decision-1',
      createdByOperationId: 'operation-1',
      createdAtMs: 4,
    })).toThrow();
  });

  it('links an admitted relation candidate and historicizes both facts when either head moves', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-a', 'revision-a', 'WorldClaim');
    insertFinalRevision(repository, 'cognition-b', 'revision-b', 'WorldClaim');
    database.run(
      `INSERT INTO cg_model_calls (
         model_call_id, operation_id, round_no, http_attempts, repair_used,
         latency_ms, status, error_code, created_at_ms
       ) VALUES ('model-call-1', 'operation-1', 1, 1, 0, 1, 'SUCCEEDED', NULL, 3)`,
    );
    database.run(
      `INSERT INTO cg_interpretations (
         interpretation_id, operation_id, model_call_id, round_no, statement,
         proposed_type, applicability_json, allowed_influence_json, temporal_validity,
         uncertainty, assertion_status, rationale_summary, target_span_refs_json,
         source_revision_refs_json, relation_kind, relation_revision_id, created_at_ms
       ) VALUES (
         'interpretation-1', 'operation-1', 'model-call-1', 1, 'candidate statement',
         'WorldClaim', ?, '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED',
         'supports target', '["span-1"]', '["source-revision-1"]',
         'SUPPORTS', 'revision-b', 3
       )`,
      JSON.stringify(broadApplicability),
    );
    database.run(
      `INSERT INTO cg_proposals (
         proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest,
         cognition_type, applicability_json, allowed_influence_json, temporal_validity,
         uncertainty, assertion_status, disposition, cognition_id, created_at_ms
       ) VALUES ('proposal-1', 'identity-1', 'operation-1', 'candidate statement', 'digest',
         'WorldClaim', ?, '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED',
         'COMMITTED', 'cognition-a', 3)`,
      JSON.stringify(broadApplicability),
    );
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         result_cognition_id, result_revision_id, created_at_ms
       ) VALUES ('decision-1', 'operation-1', 'proposal-1', 'ACCEPT', 'TEST',
         'cognition-a', 'revision-a', 3)`,
    );
    repository.insertRelationCandidate({
      candidateId: 'candidate-1',
      interpretationId: 'interpretation-1',
      operationId: 'operation-1',
      fromProposalId: 'proposal-1',
      fromCognitionId: 'cognition-a',
      fromRevisionId: 'revision-a',
      toRevisionId: 'revision-b',
      relationType: 'SUPPORTS',
      confidence: 0.9,
      explanation: 'supports target',
      state: 'PROPOSED',
      decisionReasonCode: null,
      createdAtMs: 3,
    });
    repository.insertSemanticRelation({
      relationId: 'relation-1',
      fromRevisionId: 'revision-a',
      toRevisionId: 'revision-b',
      relation: 'SUPPORTS',
      explanation: 'supports target',
      admissionDecisionId: 'decision-1',
      createdByOperationId: 'operation-1',
      createdAtMs: 3,
    });
    expect(database.all(
      `SELECT owner_kind, owner_object_id
       FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND owner_kind = 'RELATION'
       ORDER BY owner_watermark`,
    )).toEqual([{ owner_kind: 'RELATION', owner_object_id: 'relation-1' }]);
    repository.acceptRelationCandidate({
      candidateId: 'candidate-1',
      fromProposalId: 'proposal-1',
      fromCognitionId: 'cognition-a',
      fromRevisionId: 'revision-a',
      admissionDecisionId: 'decision-1',
      relationId: 'relation-1',
      updatedAtMs: 3,
    });
    expect(database.get(
      `SELECT state, accepted_relation_id FROM cg_relation_candidates
       WHERE candidate_id = 'candidate-1'`,
    )).toEqual({ state: 'ACCEPTED', accepted_relation_id: 'relation-1' });

    repository.insertRevisionSuccessor({
      revisionId: 'revision-a2', cognitionId: 'cognition-a', revisionNo: 2,
      statement: 'revised claim', type: 'WorldClaim', applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'], temporalValidity: { kind: 'STANDING' }, uncertainty: 0.1,
      assertion: 'AUTO_DERIVED', createdByOperationId: 'operation-1',
      parentRevisionId: 'revision-a', parentRelation: 'REVISES', revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', ordinal: 0 }],
      createdAtMs: 4,
    });
    expect(repository.compareAndSwapHead('cognition-a', 'revision-a', 'revision-a2')).toBe(true);
    expect(database.get(
      `SELECT lifecycle_state FROM cg_relations WHERE relation_id = 'relation-1'`,
    )).toEqual({ lifecycle_state: 'HISTORICAL' });
    expect(database.all(
      `SELECT owner_kind, owner_object_id
       FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND owner_kind = 'RELATION'
       ORDER BY owner_watermark`,
    )).toEqual([
      { owner_kind: 'RELATION', owner_object_id: 'relation-1' },
      { owner_kind: 'RELATION', owner_object_id: 'relation-1' },
    ]);
    expect(database.get(
      `SELECT state, accepted_relation_id FROM cg_relation_candidates
       WHERE candidate_id = 'candidate-1'`,
    )).toEqual({ state: 'HISTORICAL', accepted_relation_id: 'relation-1' });

    // A preexisting historical relation must not widen a later cascade's write set.
    database.run(
      `UPDATE cg_relation_candidates SET state = 'ACCEPTED'
       WHERE candidate_id = 'candidate-1'`,
    );
    insertFinalRevision(repository, 'cognition-c', 'revision-c', 'WorldClaim');
    const cascadeSnapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    const unrelated = cascadeSnapshot.items
      .find(({ cognitionId }) => cognitionId === 'cognition-c');
    expect(unrelated).toBeDefined();
    repository.retractExclusiveSourceCognitions({
      operationId: 'operation-1',
      items: [unrelated!],
      createdAtMs: 5,
    });
    expect(database.get(
      `SELECT state, accepted_relation_id FROM cg_relation_candidates
       WHERE candidate_id = 'candidate-1'`,
    )).toEqual({ state: 'ACCEPTED', accepted_relation_id: 'relation-1' });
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
      requestIdFingerprint: null,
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

  it('keyset-pages exclusive Source candidates and fails closed on a missing statement-size scalar', () => {
    const { database, repository } = setup();
    for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
      insertFinalRevision(
        repository,
        `paged-cognition-${ordinal}`,
        `paged-revision-${ordinal}`,
        'WorldClaim',
      );
    }
    const first = repository.scanExclusiveSourceDeletionCandidates({
      sourceRevisionIds: ['source-revision-1'],
      afterRevisionId: null,
      limit: 2,
    });
    expect(first).toMatchObject({ scannedCount: 2, exclusiveCount: 2 });
    expect(first.nextRevisionId).toBe('paged-revision-2');
    const second = repository.scanExclusiveSourceDeletionCandidates({
      sourceRevisionIds: ['source-revision-1'],
      afterRevisionId: first.nextRevisionId,
      limit: 2,
    });
    expect(second).toMatchObject({
      watermark: first.watermark,
      scannedCount: 1,
      exclusiveCount: 1,
      nextRevisionId: null,
    });

    database.run(
      `UPDATE cg_cognitions SET current_statement_utf8_bytes = NULL
       WHERE cognition_id = 'paged-cognition-3'`,
    );
    expect(() => repository.scanExclusiveSourceDeletionCandidates({
      sourceRevisionIds: ['source-revision-1'],
      afterRevisionId: 'paged-revision-2',
      limit: 2,
    })).toThrowError(CognitionStateCorrupt);
  });

  it('retracts a large cascade atomically and hands each projection one operation receipt', () => {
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
      SET current_revision_id = 'batch-revision-' || substr(cognition_id, length('batch-cognition-') + 1),
          current_statement_utf8_bytes = length(CAST('canonical statement ' ||
            substr(cognition_id, length('batch-cognition-') + 1) AS BLOB))
      WHERE cognition_id LIKE 'batch-cognition-%';
      UPDATE cg_owner_state SET active_head_count = active_head_count + 1001 WHERE owner_id = 1;
    `);
    const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    const items = snapshot.items.filter(({ cognitionId }) => cognitionId.startsWith('batch-cognition-'));
    expect(items).toHaveLength(1_001);
    const watermarkBeforeRetraction = repository.cognitionHeadIdentity().watermark;

    repository.insertTrigger({
      triggerId: 'batch-cascade-trigger', kind: 'USER_REVISION', sourceRevisionId: null,
      observedDeletionGeneration: 0, processorVersion: 'global-source-cascade-v1',
      priority: 100, createdAtMs: 4, requestIdFingerprint: null,
    });
    repository.insertOperation({
      operationId: 'batch-cascade-operation', triggerId: 'batch-cascade-trigger', state: 'completed',
      inputDigest: 'sha256:batch', permissionSnapshot: null, interpretationRounds: 0,
      retryCount: 0, nextRunAtMs: null, waitingDeadlineMs: null, lastErrorCode: null,
      claimToken: null, claimedAtMs: null, leaseUntilMs: null, resultRevisionId: null,
      failureCode: null, createdAtMs: 4, updatedAtMs: 4, terminalAtMs: 4,
    });
    repository.retractExclusiveSourceCognitions({
      operationId: 'batch-cascade-operation', items,
      createdAtMs: 4,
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
    expect(database.all(
      `SELECT projection_kind, owner_kind, owner_object_id
       FROM app_projection_work_receipts
       WHERE owner_object_id = 'batch-cascade-operation'
         AND owner_kind = 'COGNITION_OPERATION'
       ORDER BY projection_kind`,
    )).toEqual([
      {
        projection_kind: 'GARDEN',
        owner_kind: 'COGNITION_OPERATION',
        owner_object_id: 'batch-cascade-operation',
      },
      {
        projection_kind: 'HIVE',
        owner_kind: 'COGNITION_OPERATION',
        owner_object_id: 'batch-cascade-operation',
      },
    ]);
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

  it('keeps Topic and Collection organization separate from cognition authority', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'organized-cognition', 'organized-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const headBefore = repository.cognitionHeadIdentity();
    const contextBefore = contextWatermark(database);

    const suggested = organization.suggestTopic('  systems  ', 'operation-1');
    expect(suggested).toMatchObject({ displayName: 'systems', state: 'SUGGESTED' });
    expect(organization.confirmTopic(suggested.topicId, 'systems')).toMatchObject({
      state: 'CONFIRMED',
      authorizedByUserId: 'user-1',
    });
    const corrected = organization.suggestTopic('old name', 'operation-1');
    expect(organization.confirmTopic(corrected.topicId, 'new name')).toMatchObject({
      displayName: 'new name',
      state: 'CORRECTED',
    });
    organization.addTopicMembership(suggested.topicId, 'organized-cognition');
    const userTopic = organization.createTopic('architecture', 'organized-cognition', 'topic-create-1');
    expect(userTopic).toMatchObject({ state: 'CONFIRMED', authorizedByUserId: 'user-1' });
    const watermarkAfterTopic = contextWatermark(database);
    expect(organization.createTopic(' architecture ', 'organized-cognition', 'topic-create-1'))
      .toEqual(userTopic);
    expect(contextWatermark(database)).toBe(watermarkAfterTopic);
    expect(() => organization.createTopic('different', 'organized-cognition', 'topic-create-1'))
      .toThrowError(CognitionOrganizationConflict);

    const parent = organization.createCollection('parent', null, 'collection-create-parent-1');
    expect(organization.createCollection('parent', null, 'collection-create-parent-1')).toEqual(parent);
    expect(() => organization.createCollection(
      'parent',
      'organized-cognition',
      'collection-create-parent-1',
    )).toThrowError(CognitionOrganizationConflict);
    const child = organization.createCollection('child', null, 'collection-create-child-1');
    const grandchild = organization.createCollection('grandchild', null, 'collection-create-grandchild-1');
    organization.nestCollection(parent.collectionId, child.collectionId);
    organization.nestCollection(child.collectionId, grandchild.collectionId);
    expect(() => organization.nestCollection(grandchild.collectionId, parent.collectionId))
      .toThrowError(CognitionOrganizationConflict);
    organization.addCollectionItem(parent.collectionId, 'organized-cognition');
    organization.addCollectionItem(child.collectionId, 'organized-cognition');
    expect(organization.inspect('organized-cognition')).toMatchObject({
      cognitionId: 'organized-cognition',
      topics: [
        expect.objectContaining({ displayName: 'systems' }),
        expect.objectContaining({ displayName: 'architecture' }),
      ],
      collections: [
        expect.objectContaining({ displayName: 'parent' }),
        expect.objectContaining({ displayName: 'child' }),
      ],
      nextCursor: null,
    });
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_collection_items
       WHERE cognition_id = 'organized-cognition'`,
    )?.count).toBe(2);

    organization.deleteCollection(parent.collectionId);
    expect(database.get(
      `SELECT cognition_id, current_revision_id, lifecycle_state
       FROM cg_cognitions WHERE cognition_id = 'organized-cognition'`,
    )).toEqual({
      cognition_id: 'organized-cognition',
      current_revision_id: 'organized-r1',
      lifecycle_state: 'ACTIVE',
    });
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_collection_items
       WHERE cognition_id = 'organized-cognition'`,
    )?.count).toBe(1);
    expect(repository.cognitionHeadIdentity()).toEqual(headBefore);
    expect(contextWatermark(database)).toBeGreaterThan(contextBefore);
  });

  it('paginates organization from one sequence snapshot and binds the cursor to cognition', () => {
    const { repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'organized-cognition', 'organized-r1', 'WorldClaim');
    insertFinalRevision(repository, 'other-cognition', 'other-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    for (const [index, name] of ['one', 'two', 'three'].entries()) {
      organization.createTopic(name, 'organized-cognition', `topic-page-${index}`);
    }

    const first = organization.inspect('organized-cognition', { cursor: null, limit: 1 });
    expect(first).toMatchObject({ topics: [{ displayName: 'one' }] });
    expect(first?.nextCursor).not.toBeNull();
    expect(() => organization.inspect('other-cognition', {
      cursor: first!.nextCursor!,
      limit: 1,
    })).toThrowError(CognitionOrganizationCursorInvalid);

    organization.createTopic('after-snapshot', 'organized-cognition', 'topic-page-late');
    const snapshotNames = [...first!.topics.map((topic) => topic.displayName)];
    let cursor = first!.nextCursor;
    while (cursor !== null) {
      const page = organization.inspect('organized-cognition', { cursor, limit: 1 });
      expect(page).not.toBeNull();
      snapshotNames.push(...page!.topics.map((topic) => topic.displayName));
      cursor = page!.nextCursor;
    }
    expect(snapshotNames).toEqual(['one', 'two', 'three']);

    const freshNames: string[] = [];
    cursor = null;
    do {
      const page = organization.inspect('organized-cognition', { cursor, limit: 1 });
      expect(page).not.toBeNull();
      freshNames.push(...page!.topics.map((topic) => topic.displayName));
      cursor = page!.nextCursor;
    } while (cursor !== null);
    expect(freshNames).toEqual(['one', 'two', 'three', 'after-snapshot']);
  });

  it('advances the Context watermark only for real organization changes', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'organized-cognition', 'organized-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');

    const topic = organization.createTopic('systems', 'organized-cognition', 'topic-create-2');
    const afterTopic = contextWatermark(database);
    organization.addTopicMembership(topic.topicId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterTopic);
    organization.removeTopicMembership(topic.topicId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterTopic + 1);
    organization.removeTopicMembership(topic.topicId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterTopic + 1);

    const suggested = organization.suggestTopic('suggested', 'operation-1');
    organization.confirmTopic(suggested.topicId, 'suggested');
    const afterConfirmation = contextWatermark(database);
    expect(organization.confirmTopic(suggested.topicId, 'suggested')).toMatchObject({
      state: 'CONFIRMED',
      displayName: 'suggested',
    });
    expect(contextWatermark(database)).toBe(afterConfirmation);

    const parent = organization.createCollection(
      'parent',
      'organized-cognition',
      'collection-create-parent-2',
    );
    const child = organization.createCollection('child', null, 'collection-create-child-2');
    const afterCollections = contextWatermark(database);
    organization.addCollectionItem(parent.collectionId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterCollections);
    organization.removeCollectionItem(parent.collectionId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterCollections + 1);
    organization.removeCollectionItem(parent.collectionId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterCollections + 1);
    organization.nestCollection(parent.collectionId, child.collectionId);
    const afterNesting = contextWatermark(database);
    organization.nestCollection(parent.collectionId, child.collectionId);
    expect(contextWatermark(database)).toBe(afterNesting);
    organization.unnestCollection(parent.collectionId, child.collectionId);
    expect(contextWatermark(database)).toBe(afterNesting + 1);
    organization.unnestCollection(parent.collectionId, child.collectionId);
    expect(contextWatermark(database)).toBe(afterNesting + 1);

    const renamed = organization.renameCollection(parent.collectionId, 'parent');
    expect(renamed.displayName).toBe('parent');
    expect(contextWatermark(database)).toBe(afterNesting + 1);
    expect(() => organization.removeCollectionItem('missing', 'organized-cognition'))
      .toThrowError(CognitionOrganizationConflict);
    expect(() => organization.removeTopicMembership(topic.topicId, 'missing'))
      .toThrowError(CognitionOrganizationConflict);
    expect(contextWatermark(database)).toBe(afterNesting + 1);
  });

  it('bounds organization names and makes ALLOW a DENY-only transition without changing grants or generations', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'exception-cognition', 'exception-r1', 'WorldClaim');
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('USER', 'user-1', 7, 1)`,
    );
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const authorityBefore = {
      grants: database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      permission: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletion: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
      head: repository.cognitionHeadIdentity(),
    };

    expect(() => organization.createCollection('界'.repeat(171), null, 'oversize-collection'))
      .toThrowError(CognitionOrganizationInvalid);
    expect(() => organization.setDeliveryException('exception-cognition', 'agent-1', 'ALLOW'))
      .toThrowError(CognitionOrganizationConflict);
    const contextBeforeInvalidAgent = contextWatermark(database);
    expect(() => organization.setDeliveryException('exception-cognition', 'missing-agent', 'DENY'))
      .toThrowError(CognitionOrganizationConflict);
    expect(contextWatermark(database)).toBe(contextBeforeInvalidAgent);
    organization.setDeliveryException('exception-cognition', 'agent-1', 'DENY');
    expect(organizationRepository.deliveryException('exception-cognition', 'agent-1')).toBe('DENY');
    organization.setDeliveryException('exception-cognition', 'agent-1', 'ALLOW');
    expect(organizationRepository.deliveryException('exception-cognition', 'agent-1')).toBe('ALLOW');
    organization.setDeliveryException('exception-cognition', 'agent-1', 'INHERIT');
    expect(organizationRepository.deliveryException('exception-cognition', 'agent-1')).toBe('INHERIT');

    expect({
      grants: database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      permission: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletion: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
      head: repository.cognitionHeadIdentity(),
    }).toEqual(authorityBefore);
  });
});
