import { afterEach, describe, expect, it } from 'vitest';
import { judgmentStandardPayloadDigest } from '../../modules/cognition/judgment-standard-digest.js';
import { evidenceGapSourceCutDigest } from '../../modules/cognition/evidence-gap-digest.js';
import {
  broadApplicability,
  CognitionStateCorrupt,
  createGlobalCognitionTestHarness,
  createHash,
  insertFinalRevision,
  sourceDeletionSnapshot,
} from '../../test-support/global-cognition-test-support.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(harness.cleanup);

describe('global Cognition relations', () => {
  it('rolls back every retraction when a later bounded revision batch fails', () => {
    const { database, repository } = setup();
    database.transaction(() => {
      for (let index = 0; index < 1_001; index += 1) {
        insertFinalRevision(repository, `batch-cognition-${index}`, `batch-revision-${index}`, 'WorldClaim');
      }
    });
    const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    expect(snapshot.items).toHaveLength(1_001);
    const before = database.get('SELECT * FROM cg_owner_state');
    const originalRun = database.run.bind(database);
    let revisionBatches = 0;
    database.run = (sql, ...parameters) => {
      if (sql.trimStart().startsWith('INSERT INTO cg_revisions')) {
        revisionBatches += 1;
        if (revisionBatches === 2) throw new Error('injected later batch failure');
      }
      return originalRun(sql, ...parameters);
    };
    try {
      expect(() =>
        repository.retractExclusiveSourceCognitions({
          sourceId: 'source-1',
          operationId: 'operation-1',
          items: snapshot.items,
          createdAtMs: 4,
        }),
      ).toThrow('injected later batch failure');
    } finally {
      database.run = originalRun;
    }
    expect(revisionBatches).toBe(2);
    expect(database.get('SELECT COUNT(*) AS count FROM cg_revisions')).toEqual({ count: 1_001 });
    expect(database.get("SELECT COUNT(*) AS count FROM cg_cognitions WHERE lifecycle_state = 'ACTIVE'")).toEqual({ count: 1_001 });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_revision_parents')).toEqual({ count: 0 });
    expect(database.get('SELECT * FROM cg_owner_state')).toEqual(before);
    repository.retractExclusiveSourceCognitions({ sourceId: 'source-1', operationId: 'operation-1', items: snapshot.items, createdAtMs: 5 });
    expect(database.get("SELECT COUNT(*) AS count FROM cg_cognitions WHERE lifecycle_state = 'WITHDRAWN'")).toEqual({ count: 1_001 });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_revision_parents')).toEqual({ count: 1_001 });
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
         source_revision_refs_json, relation_judgments_json, created_at_ms
       ) VALUES (
         'interpretation-1', 'operation-1', 'model-call-1', 1, 'candidate statement',
         'WorldClaim', ?, '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED',
         'supports target', '["span-1"]', '["source-revision-1"]',
         '[{"revisionId":"revision-b","kind":"SUPPORTS","confidence":0.9,"explanation":"supports target"}]', 3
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
    expect(
      database.all(
        `SELECT owner_kind, owner_object_id
       FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND owner_kind = 'RELATION'
       ORDER BY owner_watermark`,
      ),
    ).toEqual([{ owner_kind: 'RELATION', owner_object_id: 'relation-1' }]);
    repository.acceptRelationCandidate({
      candidateId: 'candidate-1',
      fromProposalId: 'proposal-1',
      fromCognitionId: 'cognition-a',
      fromRevisionId: 'revision-a',
      admissionDecisionId: 'decision-1',
      relationId: 'relation-1',
      updatedAtMs: 3,
    });
    expect(
      database.get(
        `SELECT state, accepted_relation_id FROM cg_relation_candidates
       WHERE candidate_id = 'candidate-1'`,
      ),
    ).toEqual({ state: 'ACCEPTED', accepted_relation_id: 'relation-1' });

    repository.insertRevisionSuccessor({
      revisionId: 'revision-a2',
      cognitionId: 'cognition-a',
      revisionNo: 2,
      statement: 'revised claim',
      type: 'WorldClaim',
      applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'revision-a',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', ordinal: 0 }],
      createdAtMs: 4,
    });
    expect(repository.compareAndSwapHead('cognition-a', 'revision-a', 'revision-a2')).toBe(true);
    expect(database.get(`SELECT lifecycle_state FROM cg_relations WHERE relation_id = 'relation-1'`)).toEqual({
      lifecycle_state: 'HISTORICAL',
    });
    expect(
      database.all(
        `SELECT owner_kind, owner_object_id
       FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND owner_kind = 'RELATION'
       ORDER BY owner_watermark`,
      ),
    ).toEqual([
      { owner_kind: 'RELATION', owner_object_id: 'relation-1' },
      { owner_kind: 'RELATION', owner_object_id: 'relation-1' },
    ]);
    expect(
      database.get(
        `SELECT state, accepted_relation_id FROM cg_relation_candidates
       WHERE candidate_id = 'candidate-1'`,
      ),
    ).toEqual({ state: 'HISTORICAL', accepted_relation_id: 'relation-1' });

    // A preexisting historical relation must not widen a later cascade's write set.
    database.run(
      `UPDATE cg_relation_candidates SET state = 'ACCEPTED'
       WHERE candidate_id = 'candidate-1'`,
    );
    insertFinalRevision(repository, 'cognition-c', 'revision-c', 'WorldClaim');
    const cascadeSnapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    const unrelated = cascadeSnapshot.items.find(({ cognitionId }) => cognitionId === 'cognition-c');
    expect(unrelated).toBeDefined();
    repository.retractExclusiveSourceCognitions({
      operationId: 'operation-1',
      sourceId: 'source-1',
      items: [unrelated!],
      createdAtMs: 5,
    });
    expect(
      database.get(
        `SELECT state, accepted_relation_id FROM cg_relation_candidates
       WHERE candidate_id = 'candidate-1'`,
      ),
    ).toEqual({ state: 'ACCEPTED', accepted_relation_id: 'relation-1' });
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
    insertFinalRevision(repository, 'exclusive', 'exclusive-r1', 'UserDecision');
    insertFinalRevision(repository, 'mixed', 'mixed-r1', 'UserDecision');
    const judgmentPayload = {
      trigger: { decisionDomain: 'test', situationSummary: 'test', requiredCues: ['test'], excludedCues: [] },
      judgmentMoves: [{ kind: 'CHECK', prompt: 'test', materiality: 'REQUIRED' }],
      evidenceRequirements: [
        {
          role: 'SUPPORT',
          description: 'test',
          acceptableSourceKindIds: ['USER_COMMAND'],
          minIndependentGroups: 1,
          requiresObjectiveObservation: false,
        },
      ],
      applicability: broadApplicability,
      recommendedObservation: null,
    } as const;
    database.run(
      `INSERT INTO se_user_command_receipts (
         command_id, feedback_id, typed_kind, source_id, source_revision_id,
         evidence_span_id, command_fingerprint, created_at_ms
       ) VALUES ('standard-command', NULL, 'JUDGMENT_STANDARD_COMMAND_V1', 'source-1',
                 'source-revision-1', 'span-1', ?, 3)`,
      'a'.repeat(64),
    );
    database.run(
      `INSERT INTO se_user_command_receipts (
         command_id, feedback_id, typed_kind, source_id, source_revision_id,
         evidence_span_id, command_fingerprint, created_at_ms
       ) VALUES ('mixed-standard-command', NULL, 'JUDGMENT_STANDARD_COMMAND_V1', 'source-1',
                 'source-revision-1', 'span-1', ?, 3)`,
      'c'.repeat(64),
    );
    database.run(
      `INSERT INTO cg_judgment_standard_payloads (
         cognitive_revision_id, semantic_form, command_id, payload_version, payload_json,
         canonical_digest, norm_source_revision_id, norm_evidence_span_id,
         material_applicability_covered, created_at_ms
       ) VALUES ('exclusive-r1', 'JUDGMENT_STANDARD_V1', 'standard-command', 1, ?, ?,
                 'source-revision-1', 'span-1', 1, 3)`,
      JSON.stringify(judgmentPayload),
      judgmentStandardPayloadDigest(judgmentPayload),
    );
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         result_cognition_id, result_revision_id, created_at_ms
       ) VALUES ('standard-admission', 'operation-1', NULL, 'ACCEPT', 'DIRECT_USER_NORM',
                 'exclusive', 'exclusive-r1', 3)`,
    );
    database.run(
      `INSERT INTO cg_judgment_standard_payloads (
         cognitive_revision_id, semantic_form, command_id, payload_version, payload_json,
         canonical_digest, norm_source_revision_id, norm_evidence_span_id,
         material_applicability_covered, created_at_ms
       ) VALUES ('mixed-r1', 'JUDGMENT_STANDARD_V1', 'mixed-standard-command', 1, ?, ?,
                 'source-revision-1', 'span-1', 1, 3)`,
      JSON.stringify(judgmentPayload),
      judgmentStandardPayloadDigest(judgmentPayload),
    );
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         result_cognition_id, result_revision_id, created_at_ms
       ) VALUES ('mixed-standard-admission', 'operation-1', NULL, 'ACCEPT', 'DIRECT_USER_NORM',
                 'mixed', 'mixed-r1', 3)`,
    );
    database.run(
      `INSERT INTO cg_evidence_gaps (
         gap_id, gap_identity, target_kind, judgment_revision_id, requirement_ordinal,
         requirement_json, applicability_json, state, source_cut_digest,
         causal_root_ref, generation, created_at_ms, updated_at_ms
       ) VALUES ('gap-1', ?, 'STANDARD_REQUIREMENT', 'exclusive-r1', 0,
                 ?, ?, 'OPEN', ?, 'judgment:exclusive-r1', 1, 3, 3)`,
      'b'.repeat(64),
      JSON.stringify(judgmentPayload.evidenceRequirements[0]),
      JSON.stringify(judgmentPayload.applicability),
      evidenceGapSourceCutDigest([{ sourceRevisionId: 'source-revision-1', evidenceSpanId: 'span-1', sourceGeneration: 1 }]),
    );
    database.run(
      `INSERT INTO cg_evidence_gaps (
         gap_id, gap_identity, target_kind, judgment_revision_id, requirement_ordinal,
         requirement_json, applicability_json, state, source_cut_digest,
         causal_root_ref, generation, created_at_ms, updated_at_ms
       ) VALUES ('gap-2', ?, 'STANDARD_REQUIREMENT', 'mixed-r1', 0,
                 ?, ?, 'OPEN', ?, 'judgment:mixed-r1', 1, 3, 3)`,
      'd'.repeat(64),
      JSON.stringify(judgmentPayload.evidenceRequirements[0]),
      JSON.stringify(judgmentPayload.applicability),
      evidenceGapSourceCutDigest([{ sourceRevisionId: 'source-revision-1', evidenceSpanId: 'span-1', sourceGeneration: 1 }]),
    );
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
    database.run(`UPDATE cg_revisions SET statement = ? WHERE cognitive_revision_id = 'exclusive-r1'`, canonicalStatement);

    const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        cognitionId: 'exclusive',
        currentRevisionId: 'exclusive-r1',
        cognitionType: 'UserDecision',
        basisCount: 2,
      }),
    ]);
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
      operationKind: 'INTERPRETATION',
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
      sourceId: 'source-1',
      operationId: 'cascade-operation',
      items: snapshot.items,
      createdAtMs: 4,
    });

    expect(
      database.get(
        `SELECT cognition.lifecycle_state, cognition.current_revision_id, revision.statement
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.cognition_id = 'exclusive'`,
      ),
    ).toMatchObject({ lifecycle_state: 'WITHDRAWN', statement: canonicalStatement });
    expect(database.get(`SELECT lifecycle_state, current_revision_id FROM cg_cognitions WHERE cognition_id = 'mixed'`)).toEqual({
      lifecycle_state: 'ACTIVE',
      current_revision_id: 'mixed-r1',
    });
    expect(database.get(`SELECT relation FROM cg_revision_parents WHERE parent_revision_id = 'exclusive-r1'`)).toEqual({
      relation: 'RETRACTS',
    });
    expect(
      database.get(
        `SELECT payload.command_id, payload.canonical_digest
         FROM cg_cognitions AS cognition
         JOIN cg_judgment_standard_payloads AS payload
           ON payload.cognitive_revision_id = cognition.current_revision_id
         WHERE cognition.cognition_id = 'exclusive'`,
      ),
    ).toEqual({ command_id: null, canonical_digest: judgmentStandardPayloadDigest(judgmentPayload) });
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_revision_evidence
       WHERE cognitive_revision_id <> 'exclusive-r1'
         AND cognitive_revision_id IN (
           SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = 'exclusive'
         )`,
      )?.count,
    ).toBe(2);
    expect(database.get(`SELECT state, generation, source_cut_digest FROM cg_evidence_gaps WHERE gap_id = 'gap-1'`)).toEqual({
      state: 'INVALIDATED',
      generation: 2,
      source_cut_digest: evidenceGapSourceCutDigest([]),
    });
    expect(database.get(`SELECT state, generation, source_cut_digest FROM cg_evidence_gaps WHERE gap_id = 'gap-2'`)).toEqual({
      state: 'INVALIDATED',
      generation: 2,
      source_cut_digest: evidenceGapSourceCutDigest([]),
    });
  });

  it('fails an exclusive Source retraction when a direct standard lost its payload companion', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'standard', 'standard-r1', 'UserDecision');
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         result_cognition_id, result_revision_id, created_at_ms
       ) VALUES ('missing-standard-admission', 'operation-1', NULL, 'ACCEPT', 'DIRECT_USER_NORM',
                 'standard', 'standard-r1', 3)`,
    );
    const snapshot = sourceDeletionSnapshot(repository, ['source-revision-1']);

    expect(() =>
      repository.retractExclusiveSourceCognitions({
        sourceId: 'source-1',
        operationId: 'operation-1',
        items: snapshot.items,
        createdAtMs: 4,
      }),
    ).toThrow(CognitionStateCorrupt);
    expect(database.get(`SELECT current_revision_id, lifecycle_state FROM cg_cognitions WHERE cognition_id = 'standard'`)).toEqual({
      current_revision_id: 'standard-r1',
      lifecycle_state: 'ACTIVE',
    });
    expect(database.get(`SELECT COUNT(*) AS count FROM cg_revisions WHERE cognition_id = 'standard'`)).toEqual({ count: 1 });
  });

  it('keyset-pages exclusive Source candidates and fails closed on a missing statement-size scalar', () => {
    const { database, repository } = setup();
    for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
      insertFinalRevision(repository, `paged-cognition-${ordinal}`, `paged-revision-${ordinal}`, 'WorldClaim');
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
    expect(() =>
      repository.scanExclusiveSourceDeletionCandidates({
        sourceRevisionIds: ['source-revision-1'],
        afterRevisionId: 'paged-revision-2',
        limit: 2,
      }),
    ).toThrowError(CognitionStateCorrupt);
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
      triggerId: 'batch-cascade-trigger',
      kind: 'USER_REVISION',
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      processorVersion: 'global-source-cascade-v1',
      priority: 100,
      createdAtMs: 4,
      requestIdFingerprint: null,
    });
    repository.insertOperation({
      operationId: 'batch-cascade-operation',
      operationKind: 'INTERPRETATION',
      triggerId: 'batch-cascade-trigger',
      state: 'completed',
      inputDigest: 'sha256:batch',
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
      operationId: 'batch-cascade-operation',
      sourceId: 'source-1',
      items,
      createdAtMs: 4,
    });

    expect(repository.cognitionHeadIdentity().watermark).toBe(watermarkBeforeRetraction + 1);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_cognitions
       WHERE cognition_id LIKE 'batch-cognition-%' AND lifecycle_state = 'WITHDRAWN'`,
      )?.count,
    ).toBe(1_001);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_revision_parents
       WHERE cognitive_revision_id IN (
         SELECT current_revision_id FROM cg_cognitions WHERE cognition_id LIKE 'batch-cognition-%'
       )`,
      )?.count,
    ).toBe(1_001);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_revision_evidence
       WHERE cognitive_revision_id IN (
         SELECT current_revision_id FROM cg_cognitions WHERE cognition_id LIKE 'batch-cognition-%'
       )`,
      )?.count,
    ).toBe(1_001);
    expect(
      database.all(
        `SELECT projection_kind, owner_kind, owner_object_id
       FROM app_projection_work_receipts
       WHERE owner_object_id = 'batch-cascade-operation'
         AND owner_kind = 'COGNITION_OPERATION'
       ORDER BY projection_kind`,
      ),
    ).toEqual([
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
});
