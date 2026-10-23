import { randomUUID } from 'node:crypto';
import type { PreparedContextPack } from '../../modules/context/context-contract.js';
import { canonicalRetrievalRerankReceiptJson } from '../../modules/context/retrieval-rerank-receipt.js';
import { canonicalRetrievalVectorReceiptJson } from '../../modules/context/retrieval-vector-receipt.js';
import type { SqliteDatabase } from './database.js';

export function persistContextPackDetails(
  db: SqliteDatabase,
  details: Pick<PreparedContextPack, 'packId' | 'retrievalTrace' | 'items' | 'decisions' | 'evaluatedAtMs' | 'evidenceAnswer'>,
): void {
  db.run(
    `INSERT INTO ct_context_retrieval_traces (
         pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
         eligibility_digest, deletion_generation, eligible_count,
         rejection_counts_json, lexical_candidate_count, lexical_state,
         vector_candidate_count, vector_state, vector_receipt_json,
         relation_candidate_count, relation_state,
         rerank_candidate_count, rerank_state, rerank_receipt_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    details.packId,
    details.retrievalTrace.evaluatedAtMs,
    Number(details.retrievalTrace.cognitionWatermark),
    details.retrievalTrace.contextWatermark,
    details.retrievalTrace.eligibilityDigest,
    details.retrievalTrace.deletionGeneration,
    details.retrievalTrace.eligibleCount,
    JSON.stringify(details.retrievalTrace.rejectionCounts),
    details.retrievalTrace.lexicalCandidateCount,
    details.retrievalTrace.lexicalState,
    details.retrievalTrace.vectorCandidateCount,
    details.retrievalTrace.vectorState,
    details.retrievalTrace.vectorReceipt === null ? null : canonicalRetrievalVectorReceiptJson(details.retrievalTrace.vectorReceipt),
    details.retrievalTrace.relationCandidateCount,
    details.retrievalTrace.relationState,
    details.retrievalTrace.rerankCandidateCount,
    details.retrievalTrace.rerankState,
    details.retrievalTrace.rerankReceipt === null ? null : canonicalRetrievalRerankReceiptJson(details.retrievalTrace.rerankReceipt),
  );
  for (const [ordinal, item] of details.items.entries()) {
    db.run(
      `INSERT INTO ct_context_pack_items (
           pack_id, ordinal, cognition_id, cognitive_revision_id, cognition_type,
           statement, applicability_summary, allowed_influence_json, temporal_summary,
           uncertainty, conflict_notice, provenance_health, inclusion_codes_json,
           evidence_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      details.packId,
      ordinal,
      item.cognitionId,
      item.revisionId,
      item.type,
      item.statement,
      item.applicabilitySummary,
      JSON.stringify(item.allowedInfluence),
      item.temporalSummary,
      item.uncertainty,
      item.conflictNotice,
      item.provenanceHealth,
      JSON.stringify(item.inclusionCodes),
      item.evidenceState,
    );
    for (const [evidenceOrdinal, span] of item.evidenceSpans.entries()) {
      db.run(
        `INSERT INTO ct_context_pack_evidence_spans (
             pack_id, item_ordinal, evidence_ordinal, evidence_span_id,
             source_revision_id, source_id, revision_seq, fragment_ordinal,
             evidence_role, link_role, link_ordinal, start_utf8_byte,
             end_utf8_byte, quote_sha256, line_start, line_end
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        details.packId,
        ordinal,
        evidenceOrdinal,
        span.evidenceSpanId,
        span.sourceRevisionId,
        span.sourceId,
        span.revisionSeq,
        span.fragmentOrdinal,
        span.role,
        span.linkRole,
        span.linkOrdinal,
        span.startUtf8Byte,
        span.endUtf8Byte,
        span.quoteSha256,
        span.lineStart,
        span.lineEnd,
      );
    }
  }
  if (details.evidenceAnswer.kind === 'ANSWER') {
    for (const [claimOrdinal, claim] of details.evidenceAnswer.claims.entries()) {
      db.run(
        `INSERT INTO ct_context_evidence_answer_claims (
             pack_id, claim_ordinal, claim_text
           ) VALUES (?, ?, ?)`,
        details.packId,
        claimOrdinal,
        claim.text,
      );
      for (const [citationOrdinal, evidenceSpanId] of claim.evidenceSpanIds.entries()) {
        db.run(
          `INSERT INTO ct_context_evidence_answer_citations (
               pack_id, claim_ordinal, citation_ordinal, evidence_span_id
             ) VALUES (?, ?, ?, ?)`,
          details.packId,
          claimOrdinal,
          citationOrdinal,
          evidenceSpanId,
        );
      }
    }
  }
  const sourceIds = new Set(details.items.flatMap(({ evidenceSpans }) => evidenceSpans.map(({ sourceId }) => sourceId)));
  for (const sourceId of [...sourceIds].sort()) {
    db.run(`INSERT INTO ct_context_pack_sources (pack_id, source_id) VALUES (?, ?)`, details.packId, sourceId);
  }
  for (const decision of details.decisions) {
    db.run(
      `INSERT INTO ct_context_decisions (
           decision_id, pack_id, cognition_id, cognitive_revision_id, outcome,
           reason_codes_json, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      // Decisions are pack-local opaque identities. Cluster their primary-index
      // writes while retaining the random suffix and its within-pack sort order.
      `${details.packId}:${randomUUID()}`,
      details.packId,
      decision.cognitionId,
      decision.revisionId,
      decision.outcome,
      JSON.stringify(decision.reasonCodes),
      details.evaluatedAtMs,
    );
  }
}
