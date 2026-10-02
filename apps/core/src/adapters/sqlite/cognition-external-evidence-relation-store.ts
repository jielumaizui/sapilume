import type { ExternalEvidenceRelevanceResult, ModelAttemptObserver } from '../../modules/cognition/cognition-model-port.js';
import type { EvidenceGapRecord } from '../../modules/cognition/evidence-gap-contract.js';
import type { ExternalEvidenceRelationCandidate } from '../../modules/cognition/external-evidence-relevance.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { CognitionExternalEvidencePlanConflict } from './cognition-external-evidence-plan-conflict.js';
import type { SqliteDatabase } from './database.js';

/** Cognition-owned relation attempts and current evidence cuts for external search. */
export class SqliteCognitionExternalEvidenceRelationStore {
  constructor(private readonly db: SqliteDatabase) {}

  invalidateForDeletedSource(sourceId: string): void {
    this.db.run('DELETE FROM cg_external_evidence_relation_candidates WHERE source_id = ?', sourceId);
  }

  currentWebSourceCut(gapId: string, nowMs: number) {
    return this.db
      .all<{ source_revision_id: string; evidence_span_id: string; source_generation: number }>(
        `SELECT receipt.source_revision_id, span.evidence_span_id, source.source_generation
         FROM se_web_source_receipts AS receipt
         JOIN se_sources AS source ON source.source_id = receipt.source_id
         JOIN se_external_search_operations AS operation ON operation.operation_id = receipt.operation_id
         JOIN se_evidence AS evidence ON evidence.source_revision_id = receipt.source_revision_id
         JOIN se_evidence_spans AS span ON span.evidence_id = evidence.evidence_id
         WHERE operation.gap_id = ? AND source.lifecycle_state = 'ACTIVE' AND receipt.expires_at_ms > ?
         ORDER BY receipt.source_revision_id, span.evidence_span_id`,
        gapId,
        nowMs,
      )
      .map((row) => ({
        sourceRevisionId: row.source_revision_id,
        evidenceSpanId: row.evidence_span_id,
        sourceGeneration: row.source_generation,
      }));
  }

  currentGapSourceCut(gap: EvidenceGapRecord, nowMs: number) {
    const basisSpanId =
      gap.target.kind === 'USER_REQUEST'
        ? gap.target.userEvidenceSpanId
        : gap.target.kind === 'REVIEW_FINDING_ITEM'
          ? this.db.get<{ evidence_span_id: string }>(
              `SELECT opportunity.answer_evidence_span_id AS evidence_span_id
               FROM cg_judgment_review_findings AS finding
               JOIN cg_judgment_review_opportunities AS opportunity ON opportunity.opportunity_id = finding.opportunity_id
               WHERE finding.finding_id = ?`,
              gap.target.reviewFindingId,
            )?.evidence_span_id
          : this.db.get<{ evidence_span_id: string }>(
              `SELECT norm_evidence_span_id AS evidence_span_id
               FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = ?`,
              gap.target.judgmentRevisionId,
            )?.evidence_span_id;
    if (basisSpanId === undefined) throw new CognitionExternalEvidencePlanConflict();
    const basis = this.db.get<{ source_revision_id: string; source_generation: number }>(
      `SELECT revision.source_revision_id, source.source_generation
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       JOIN se_sources AS source ON source.source_id = revision.source_id
       WHERE span.evidence_span_id = ? AND source.lifecycle_state = 'ACTIVE'`,
      basisSpanId,
    );
    if (basis === undefined) throw new CognitionExternalEvidencePlanConflict();
    return [
      { sourceRevisionId: basis.source_revision_id, evidenceSpanId: basisSpanId, sourceGeneration: basis.source_generation },
      ...this.currentWebSourceCut(gap.gapId, nowMs),
    ];
  }

  assessmentState(operationId: string, roundOrdinal: 1 | 2): 'SEND_INTENT_DURABLE' | 'SUCCEEDED' | 'SENT_UNKNOWN' | null {
    return (
      this.db.get<{ state: 'SEND_INTENT_DURABLE' | 'SUCCEEDED' | 'SENT_UNKNOWN' }>(
        'SELECT state FROM cg_external_evidence_relation_attempts WHERE operation_id = ? AND round_ordinal = ?',
        operationId,
        roundOrdinal,
      )?.state ?? null
    );
  }

  beginAssessment(input: {
    operationId: string;
    roundOrdinal: 1 | 2;
    inputDigest: string;
    sourceCutDigest: string;
    permissionId: string;
    permissionGeneration: number;
    inputPermissions?: readonly { permissionId: string; permissionGeneration: number }[];
    profileId: string;
    profileGeneration: number;
    destinationFingerprint: string;
    nowMs: number;
    validate: () => void;
  }): void {
    this.db.transaction(() => {
      input.validate();
      if (this.assessmentState(input.operationId, input.roundOrdinal) !== null) throw new CognitionExternalEvidencePlanConflict();
      this.db.run(
        `INSERT INTO cg_external_evidence_relation_attempts (
           operation_id, round_ordinal, state, input_digest, source_cut_digest, permission_id,
           permission_generation, profile_id, profile_generation, destination_fingerprint, created_at_ms, input_permissions_json
         ) VALUES (?, ?, 'SEND_INTENT_DURABLE', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.operationId,
        input.roundOrdinal,
        input.inputDigest,
        input.sourceCutDigest,
        input.permissionId,
        input.permissionGeneration,
        input.profileId,
        input.profileGeneration,
        input.destinationFingerprint,
        input.nowMs,
        canonicalJsonScj1(input.inputPermissions ?? [{ permissionId: input.permissionId, permissionGeneration: input.permissionGeneration }]),
      );
    });
  }

  settleModelAttempt(operationId: string, roundOrdinal: 1 | 2, settlement: Parameters<ModelAttemptObserver['settle']>[0], nowMs: number): void {
    this.db.run(
      `UPDATE cg_external_evidence_relation_attempts SET model_settlement_json = ?, model_settled_at_ms = ?
       WHERE operation_id = ? AND round_ordinal = ? AND model_settled_at_ms IS NULL`,
      canonicalJsonScj1({ ...settlement, latencyMs: Math.trunc(settlement.latencyMs), responseModelId: settlement.responseModelId ?? null }),
      nowMs,
      operationId,
      roundOrdinal,
    );
  }

  completeAssessment(input: {
    operationId: string;
    roundOrdinal: 1 | 2;
    inputDigest: string;
    sourceCutDigest: string;
    candidates: readonly (ExternalEvidenceRelevanceResult['candidates'][number] & {
      sourceId: string;
      sourceRevisionId: string;
      sourceGeneration: number;
    })[];
    nowMs: number;
    validate: () => void;
  }): void {
    this.db.transaction(() => {
      input.validate();
      const attempt = this.db.get<{ state: string; input_digest: string; source_cut_digest: string }>(
        'SELECT state, input_digest, source_cut_digest FROM cg_external_evidence_relation_attempts WHERE operation_id = ? AND round_ordinal = ?',
        input.operationId,
        input.roundOrdinal,
      );
      if (attempt?.state !== 'SEND_INTENT_DURABLE' || attempt.input_digest !== input.inputDigest || attempt.source_cut_digest !== input.sourceCutDigest)
        throw new CognitionExternalEvidencePlanConflict();
      for (const candidate of input.candidates) {
        this.db.run(
          `INSERT INTO cg_external_evidence_relation_candidates (
             operation_id, round_ordinal, source_id, source_revision_id, source_generation,
             evidence_span_id, relation, coverage
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          input.operationId,
          input.roundOrdinal,
          candidate.sourceId,
          candidate.sourceRevisionId,
          candidate.sourceGeneration,
          candidate.evidenceSpanId,
          candidate.relation,
          candidate.coverage,
        );
      }
      this.db.run(
        `UPDATE cg_external_evidence_relation_attempts SET state = 'SUCCEEDED', settled_at_ms = ?
         WHERE operation_id = ? AND round_ordinal = ?`,
        input.nowMs,
        input.operationId,
        input.roundOrdinal,
      );
    });
  }

  markAssessmentUnknown(operationId: string, roundOrdinal: 1 | 2, nowMs: number): void {
    this.db.run(
      `UPDATE cg_external_evidence_relation_attempts SET state = 'SENT_UNKNOWN', settled_at_ms = ?
       WHERE operation_id = ? AND round_ordinal = ? AND state = 'SEND_INTENT_DURABLE'`,
      nowMs,
      operationId,
      roundOrdinal,
    );
  }

  relationCandidates(operationId: string): readonly (Pick<ExternalEvidenceRelationCandidate, 'evidenceSpanId' | 'relation' | 'coverage'> & {
    sourceId: string;
    sourceRevisionId: string;
    sourceGeneration: number;
  })[] {
    return this.db
      .all<{
        source_id: string;
        source_revision_id: string;
        source_generation: number;
        evidence_span_id: string;
        relation: ExternalEvidenceRelationCandidate['relation'];
        coverage: ExternalEvidenceRelationCandidate['coverage'];
      }>(
        `SELECT candidate.source_id, candidate.source_revision_id, candidate.source_generation,
              candidate.evidence_span_id, candidate.relation, candidate.coverage
       FROM cg_external_evidence_relation_candidates AS candidate
       JOIN cg_external_evidence_relation_attempts AS attempt
         ON attempt.operation_id = candidate.operation_id AND attempt.round_ordinal = candidate.round_ordinal
       JOIN se_external_search_operations AS operation ON operation.operation_id = candidate.operation_id
       WHERE operation.gap_id = (SELECT gap_id FROM se_external_search_operations WHERE operation_id = ?)
         AND attempt.state = 'SUCCEEDED'`,
        operationId,
      )
      .map((row) => ({
        sourceId: row.source_id,
        sourceRevisionId: row.source_revision_id,
        sourceGeneration: row.source_generation,
        evidenceSpanId: row.evidence_span_id,
        relation: row.relation,
        coverage: row.coverage,
      }));
  }
}
