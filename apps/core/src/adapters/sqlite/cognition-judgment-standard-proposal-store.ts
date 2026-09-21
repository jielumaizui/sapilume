import type { CognitionJudgmentStandardProposalPayloadInsert } from '../../modules/cognition/cognition-persistence-contract.js';
import { canonicalJudgmentStandardPayloadV1 } from '../../modules/cognition/judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from '../../modules/cognition/judgment-standard-digest.js';
import type { SqliteDatabase, SqliteRunResult } from './database.js';

export function insertJudgmentStandardProposalPayload(db: SqliteDatabase, record: CognitionJudgmentStandardProposalPayloadInsert): SqliteRunResult {
  const payload = canonicalJudgmentStandardPayloadV1(record.payload);
  return db.run(
    `INSERT INTO cg_judgment_standard_proposal_payloads (
       proposal_id, semantic_form, payload_version, payload_json, canonical_digest,
       author_evidence_span_id, applicability_evidence_span_refs_json,
       decision_episode_count, provenance_group_count, group_projection_generation,
       source_cut_digest, created_at_ms
     ) VALUES (?, 'JUDGMENT_STANDARD_V1', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.proposalId,
    JSON.stringify(payload),
    judgmentStandardPayloadDigest(payload),
    record.authorEvidenceSpanId,
    JSON.stringify(record.applicabilityEvidenceSpanIds),
    record.decisionEpisodeCount,
    record.provenanceGroupCount,
    record.groupProjectionGeneration,
    record.sourceCutDigest,
    record.createdAtMs,
  );
}

export function judgmentStandardProposalPayloadDigest(db: SqliteDatabase, proposalId: string): string | null {
  return (
    db.get<{ canonical_digest: string }>('SELECT canonical_digest FROM cg_judgment_standard_proposal_payloads WHERE proposal_id = ?', proposalId)
      ?.canonical_digest ?? null
  );
}
