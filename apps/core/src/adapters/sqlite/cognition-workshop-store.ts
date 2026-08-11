import { z } from 'zod';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionAdmissionReasonCodeSchema,
  ProposedCognitionTypeSchema,
  type CognitionAdmissionReasonCode,
} from '../../modules/cognition/cognition-domain-contract.js';
import {
  COGNITION_WORKSHOP_ARTIFACT_KINDS,
  COGNITION_WORKSHOP_PAGE_MAX,
  type CognitionWorkshopAdmissionRecord,
  type CognitionWorkshopArtifactKind,
  type CognitionWorkshopArtifactRecord,
  type CognitionWorkshopCursor,
  type CognitionWorkshopModelCallRecord,
  type CognitionWorkshopProcessPage,
  type CognitionWorkshopProposalRecord,
  type CognitionWorkshopRelationCandidateRecord,
  type CognitionWorkshopRepository,
  type CognitionWorkshopSnapshot,
} from '../../modules/cognition/cognition-workshop-contract.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import type { CognitionOperationStore } from './cognition-operation-store.js';
import { temporalValidityFromRow } from './cognition-temporal-columns.js';
import {
  decodeCognitionInterpretationRow,
  type CognitionInterpretationRow,
} from './cognition-interpretation-row-codec.js';

type OperationReads = Pick<
  CognitionOperationStore,
  'getOperation'
>;

const KIND_ORDER = new Map(
  COGNITION_WORKSHOP_ARTIFACT_KINDS.map((kind, index) => [kind, index]),
);

function artifactId(artifact: CognitionWorkshopArtifactRecord): string {
  switch (artifact.kind) {
    case 'MODEL_CALL': return artifact.record.modelCallId;
    case 'INTERPRETATION': return artifact.record.interpretationId;
    case 'PROPOSAL': return artifact.record.proposalId;
    case 'RELATION_CANDIDATE': return artifact.record.candidateId;
    case 'ADMISSION': return artifact.record.admissionId;
  }
}

function createdAtMs(artifact: CognitionWorkshopArtifactRecord): number {
  return artifact.record.createdAtMs;
}

const compareSqliteText = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

function admissionReasonCode(value: string): CognitionAdmissionReasonCode {
  const parsed = CognitionAdmissionReasonCodeSchema.safeParse(value);
  if (!parsed.success) throw new CognitionStateCorrupt();
  return parsed.data;
}

function afterCursor(
  cursor: CognitionWorkshopCursor | null,
  kind: CognitionWorkshopArtifactKind,
  idColumn: string,
  createdAtColumn = 'created_at_ms',
): { readonly sql: string; readonly parameters: readonly SqliteValue[] } {
  if (cursor === null) return { sql: '', parameters: [] };
  const kindOrder = KIND_ORDER.get(kind)!;
  const cursorOrder = KIND_ORDER.get(cursor.artifactKind)!;
  if (kindOrder > cursorOrder) {
    return { sql: ` AND ${createdAtColumn} >= ?`, parameters: [cursor.createdAtMs] };
  }
  if (kindOrder < cursorOrder) {
    return { sql: ` AND ${createdAtColumn} > ?`, parameters: [cursor.createdAtMs] };
  }
  return {
    sql: ` AND (${createdAtColumn} > ? OR (${createdAtColumn} = ? AND ${idColumn} > ?))`,
    parameters: [cursor.createdAtMs, cursor.createdAtMs, cursor.artifactId],
  };
}

/** Bounded canonical process reads; content-safe shaping remains in Cognition. */
export class CognitionWorkshopStore implements CognitionWorkshopRepository {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly operations: OperationReads,
  ) {}

  readWorkshopProcess(
    operationId: string,
    cursor: CognitionWorkshopCursor | null,
    limit: number,
  ): CognitionWorkshopProcessPage | null {
    if (!Number.isInteger(limit) || limit < 1 || limit > COGNITION_WORKSHOP_PAGE_MAX) {
      throw new CognitionStateCorrupt();
    }
    return this.db.transaction(() => {
      const operation = this.operations.getOperation(operationId);
      if (operation === null) return null;
      const snapshot = cursor?.snapshot ?? this.snapshot(operationId);
      const queryLimit = limit + 1;
      const artifacts: CognitionWorkshopArtifactRecord[] = [
        ...this.modelCalls(operationId, cursor, snapshot.modelCallHighRowId, queryLimit),
        ...this.interpretations(operationId, cursor, snapshot.interpretationHighRowId, queryLimit),
        ...this.proposals(operationId, cursor, snapshot.proposalHighRowId, queryLimit),
        ...this.relationCandidates(
          operationId,
          cursor,
          snapshot.relationCandidateHighRowId,
          queryLimit,
        ),
        ...this.admissions(operationId, cursor, snapshot.admissionHighRowId, queryLimit),
      ].sort((left, right) =>
        createdAtMs(left) - createdAtMs(right) ||
        KIND_ORDER.get(left.kind)! - KIND_ORDER.get(right.kind)! ||
        compareSqliteText(artifactId(left), artifactId(right)),
      );
      const page = artifacts.slice(0, limit);
      const last = page.at(-1);
      return {
        operation,
        finalDetailCode: this.db.get<{ final_detail_code: string | null }>(
          'SELECT final_detail_code FROM cg_explicit_commands WHERE operation_id = ?',
          operationId,
        )?.final_detail_code ?? null,
        artifacts: page,
        nextCursor: artifacts.length > limit && last !== undefined
          ? {
              version: 1,
              operationId,
              snapshot,
              createdAtMs: createdAtMs(last),
              artifactKind: last.kind,
              artifactId: artifactId(last),
            }
          : null,
      };
    });
  }

  private snapshot(operationId: string): CognitionWorkshopSnapshot {
    const row = this.db.get<{
      model_call: string;
      interpretation: string;
      proposal: string;
      relation_candidate: string;
      admission: string;
    }>(
      `SELECT
         CAST(COALESCE((SELECT MAX(rowid) FROM cg_model_calls WHERE operation_id = ?), 0) AS TEXT)
           AS model_call,
         CAST(COALESCE((SELECT MAX(rowid) FROM cg_interpretations WHERE operation_id = ?), 0) AS TEXT)
           AS interpretation,
         CAST(COALESCE((SELECT MAX(rowid) FROM cg_proposals WHERE operation_id = ?), 0) AS TEXT)
           AS proposal,
         CAST(COALESCE((SELECT MAX(rowid) FROM cg_relation_candidates WHERE operation_id = ?), 0) AS TEXT)
           AS relation_candidate,
         CAST(COALESCE((SELECT MAX(rowid) FROM cg_admission_decisions WHERE operation_id = ?), 0) AS TEXT)
           AS admission`,
      operationId,
      operationId,
      operationId,
      operationId,
      operationId,
    );
    if (row === undefined) throw new CognitionStateCorrupt();
    return {
      modelCallHighRowId: row.model_call,
      interpretationHighRowId: row.interpretation,
      proposalHighRowId: row.proposal,
      relationCandidateHighRowId: row.relation_candidate,
      admissionHighRowId: row.admission,
    };
  }

  private modelCalls(
    operationId: string,
    cursor: CognitionWorkshopCursor | null,
    highRowId: string,
    limit: number,
  ) {
    const after = afterCursor(cursor, 'MODEL_CALL', 'model_call_id');
    return this.db.all<{
      model_call_id: string; round_no: number; http_attempts: number; latency_ms: number;
      status: CognitionWorkshopModelCallRecord['status']; model_role: 'INTERPRETATION';
      model_profile_fingerprint: string | null; input_token_count: number | null;
      output_token_count: number | null; cost_microunits: number | null; created_at_ms: number;
    }>(
      `SELECT model_call_id, round_no, http_attempts, latency_ms, status, model_role,
              model_profile_fingerprint, input_token_count, output_token_count,
              cost_microunits, created_at_ms
       FROM cg_model_calls WHERE operation_id = ? AND rowid <= CAST(? AS INTEGER)${after.sql}
       ORDER BY created_at_ms, model_call_id LIMIT ?`,
      operationId, highRowId, ...after.parameters, limit,
    ).map(({ model_call_id, round_no, http_attempts, latency_ms, status, model_role,
      model_profile_fingerprint, input_token_count, output_token_count, cost_microunits,
      created_at_ms }) => ({ kind: 'MODEL_CALL' as const, record: {
      modelCallId: model_call_id, roundNo: round_no, httpAttempts: http_attempts,
      latencyMs: latency_ms, status, modelRole: model_role,
      modelProfileFingerprint: model_profile_fingerprint, inputTokenCount: input_token_count,
      outputTokenCount: output_token_count, costMicrounits: cost_microunits,
      createdAtMs: created_at_ms,
    }}));
  }

  private interpretations(
    operationId: string,
    cursor: CognitionWorkshopCursor | null,
    highRowId: string,
    limit: number,
  ) {
    const after = afterCursor(cursor, 'INTERPRETATION', 'interpretation_id');
    return this.db.all<CognitionInterpretationRow>(
      `SELECT * FROM cg_interpretations
       WHERE operation_id = ? AND rowid <= CAST(? AS INTEGER)${after.sql}
       ORDER BY created_at_ms, interpretation_id LIMIT ?`,
      operationId,
      highRowId,
      ...after.parameters,
      limit,
    ).map((row) => ({
      kind: 'INTERPRETATION' as const,
      record: decodeCognitionInterpretationRow(row),
    }));
  }

  private proposals(
    operationId: string,
    cursor: CognitionWorkshopCursor | null,
    highRowId: string,
    limit: number,
  ) {
    const after = afterCursor(
      cursor,
      'PROPOSAL',
      'proposal.proposal_id',
      'proposal.created_at_ms',
    );
    const rows = this.db.all<{
      proposal_id: string; canonical_statement: string; cognition_type: string;
      applicability_json: string; allowed_influence_json: string; temporal_validity: string;
      effective_from_ms: number | null; expires_at_ms: number | null; uncertainty: number;
      assertion_status: CognitionWorkshopProposalRecord['assertionStatus'];
      disposition: CognitionWorkshopProposalRecord['disposition'];
      target_span_refs_json: string | null; created_at_ms: number;
    }>(
      `SELECT proposal.proposal_id, proposal.canonical_statement, proposal.cognition_type,
              proposal.applicability_json, proposal.allowed_influence_json,
              proposal.temporal_validity, proposal.effective_from_ms, proposal.expires_at_ms,
              proposal.uncertainty, proposal.assertion_status, proposal.disposition,
              interpretation.target_span_refs_json, proposal.created_at_ms
       FROM cg_proposals AS proposal
       LEFT JOIN cg_interpretations AS interpretation
         ON interpretation.interpretation_id = proposal.interpretation_id
       WHERE proposal.operation_id = ? AND proposal.rowid <= CAST(? AS INTEGER)${after.sql}
       ORDER BY proposal.created_at_ms, proposal.proposal_id LIMIT ?`,
      operationId, highRowId, ...after.parameters, limit,
    );
    const spanIdsByProposal = new Map(rows.map((row) => [
      row.proposal_id,
      z.array(z.string().min(1).max(256)).max(16).parse(
        JSON.parse(row.target_span_refs_json ?? '[]'),
      ),
    ]));
    const sourceBySpan = this.sourceIdsForEvidenceSpans(
      [...new Set([...spanIdsByProposal.values()].flat())],
    );
    return rows.map((row) => ({ kind: 'PROPOSAL' as const, record: {
      proposalId: row.proposal_id, statement: row.canonical_statement,
      type: ProposedCognitionTypeSchema.parse(row.cognition_type),
      applicability: ApplicabilityProfileSchema.parse(JSON.parse(row.applicability_json)),
      allowedInfluence: z.array(AllowedInfluenceSchema).parse(JSON.parse(row.allowed_influence_json)),
      temporalValidity: temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms),
      uncertainty: row.uncertainty, assertionStatus: row.assertion_status,
      evidenceSpans: spanIdsByProposal.get(row.proposal_id)!.map((evidenceSpanId) => ({
        evidenceSpanId,
        sourceId: sourceBySpan.get(evidenceSpanId) ?? null,
      })),
      disposition: row.disposition, createdAtMs: row.created_at_ms,
    }}));
  }

  private relationCandidates(
    operationId: string,
    cursor: CognitionWorkshopCursor | null,
    highRowId: string,
    limit: number,
  ) {
    const after = afterCursor(cursor, 'RELATION_CANDIDATE', 'candidate_id');
    return this.db.all<{
      candidate_id: string; from_cognition_id: string | null; from_revision_id: string | null;
      to_cognition_id: string; to_revision_id: string;
      relation_type: CognitionWorkshopRelationCandidateRecord['relationType']; confidence: number;
      explanation: string | null; state: CognitionWorkshopRelationCandidateRecord['state'];
      created_at_ms: number;
    }>(
      `SELECT candidate_id, from_cognition_id, from_revision_id, to_cognition_id,
              to_revision_id, relation_type, confidence, explanation, state, created_at_ms
       FROM cg_relation_candidates WHERE operation_id = ? AND rowid <= CAST(? AS INTEGER)${after.sql}
       ORDER BY created_at_ms, candidate_id LIMIT ?`,
      operationId, highRowId, ...after.parameters, limit,
    ).map((row) => ({ kind: 'RELATION_CANDIDATE' as const, record: {
      candidateId: row.candidate_id, fromCognitionId: row.from_cognition_id,
      fromRevisionId: row.from_revision_id, toCognitionId: row.to_cognition_id,
      toRevisionId: row.to_revision_id, relationType: row.relation_type,
      confidence: row.confidence, explanation: row.explanation, state: row.state,
      createdAtMs: row.created_at_ms,
    }}));
  }

  private admissions(
    operationId: string,
    cursor: CognitionWorkshopCursor | null,
    highRowId: string,
    limit: number,
  ) {
    const after = afterCursor(cursor, 'ADMISSION', 'admission_decision_id');
    return this.db.all<{
      admission_decision_id: string; decision: CognitionWorkshopAdmissionRecord['decision'];
      reason_code: string; explanation: string | null; result_cognition_id: string | null;
      result_revision_id: string | null; created_at_ms: number;
    }>(
      `SELECT admission_decision_id, decision, reason_code, explanation,
              result_cognition_id, result_revision_id, created_at_ms
       FROM cg_admission_decisions WHERE operation_id = ? AND rowid <= CAST(? AS INTEGER)${after.sql}
       ORDER BY created_at_ms, admission_decision_id LIMIT ?`,
      operationId, highRowId, ...after.parameters, limit,
    ).map((row) => ({ kind: 'ADMISSION' as const, record: {
      admissionId: row.admission_decision_id, decision: row.decision,
      reasonCode: admissionReasonCode(row.reason_code),
      explanation: row.explanation,
      resultCognitionId: row.result_cognition_id, resultRevisionId: row.result_revision_id,
      createdAtMs: row.created_at_ms,
    }}));
  }

  private sourceIdsForEvidenceSpans(spanIds: readonly string[]): ReadonlyMap<string, string> {
    if (spanIds.length === 0) return new Map();
    return new Map(this.db.all<{ evidence_span_id: string; source_id: string }>(
      `SELECT requested.evidence_span_id, source_revision.source_id
       FROM (
         SELECT CAST(value AS TEXT) AS evidence_span_id FROM json_each(?)
       ) AS requested
       JOIN se_evidence_spans AS span ON span.evidence_span_id = requested.evidence_span_id
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS source_revision
         ON source_revision.source_revision_id = evidence.source_revision_id
       JOIN se_sources AS source ON source.source_id = source_revision.source_id
       WHERE source.lifecycle_state = 'ACTIVE' AND source_revision.content_id IS NOT NULL`,
      JSON.stringify(spanIds),
    ).map((row) => [row.evidence_span_id, row.source_id]));
  }
}
