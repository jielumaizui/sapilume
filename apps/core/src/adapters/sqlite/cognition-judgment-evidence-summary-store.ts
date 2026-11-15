import type { DeliveredDecisionSituation } from '../../modules/cognition/judgment-evidence-delivery.js';
import { foldJudgmentEvidenceSummary, type JudgmentEvidenceSummary } from '../../modules/cognition/judgment-evidence-summary.js';
import { JudgmentStandardPayloadV1Schema } from '../../modules/cognition/judgment-standard-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';
import { currentJudgmentReference } from './judgment-feedback-sql.js';

interface RequirementGapRow {
  requirement_ordinal: number;
  gap_id: string;
  generation: number;
  state: 'OPEN' | 'PARTIALLY_ADDRESSED' | 'ADDRESSED' | 'INVALIDATED';
  source_cut_digest: string;
}

/** Cognition folds canonical owner refs at each delivered-situation cut. */
export class SqliteJudgmentEvidenceSummaryStore {
  constructor(private readonly db: SqliteDatabase) {}

  derive(revisionId: string, ordinal: 3 | 6 | 9, delivered: readonly DeliveredDecisionSituation[]): JudgmentEvidenceSummary {
    const standard = this.db.get<{ payload_json: string; canonical_digest: string }>(
      'SELECT payload_json, canonical_digest FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = ?',
      revisionId,
    );
    if (standard === undefined) throw new Error('JUDGMENT_EVIDENCE_STANDARD_MISSING');
    const payload = JudgmentStandardPayloadV1Schema.parse(JSON.parse(standard.payload_json));
    const gaps = new Map(
      this.db
        .all<RequirementGapRow>(
          `SELECT requirement_ordinal, gap_id, generation, state, source_cut_digest
           FROM cg_evidence_gaps WHERE judgment_revision_id = ? AND target_kind = 'STANDARD_REQUIREMENT'`,
          revisionId,
        )
        .map((row) => [row.requirement_ordinal, row] as const),
    );
    const cutAtMs = delivered[ordinal - 1]?.deliveredAtMs;
    if (cutAtMs === undefined) throw new Error('JUDGMENT_EVIDENCE_CUT_MISSING');
    const evidence = this.db.all<{ evidence_span_id: string }>(
      `SELECT link.evidence_span_id FROM cg_revision_evidence AS link
       JOIN se_evidence_spans AS span ON span.evidence_span_id = link.evidence_span_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = link.source_revision_id
       JOIN se_sources AS source ON source.source_id = revision.source_id
       WHERE link.cognitive_revision_id = ? AND source.lifecycle_state = 'ACTIVE' AND span.created_at_ms <= ?
       ORDER BY link.evidence_span_id`,
      revisionId,
      cutAtMs,
    );
    const signals = this.db.all<{ signal_id: string; kind: string }>(
      `SELECT signal.signal_id, signal.kind FROM cg_judgment_signals AS signal
       JOIN cg_user_reference_facts AS reference ON reference.reference_id = signal.reference_id
       JOIN se_evidence_spans AS span ON span.evidence_span_id = signal.user_evidence_span_id
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       JOIN se_sources AS source ON source.source_id = revision.source_id
       WHERE signal.target_revision_id = ? AND signal.created_at_ms <= ? AND source.lifecycle_state = 'ACTIVE'
         AND ${currentJudgmentReference('reference', '?')}
       ORDER BY signal.signal_id`,
      revisionId,
      cutAtMs,
      cutAtMs,
      cutAtMs,
    );
    const failures = this.db.all<{ checkpoint_id: string }>(
      `SELECT DISTINCT checkpoint.checkpoint_id FROM cg_judgment_evidence_checkpoints AS checkpoint
       LEFT JOIN cg_external_evidence_settlements AS settlement ON settlement.checkpoint_id = checkpoint.checkpoint_id
       WHERE checkpoint.judgment_revision_id = ?
         AND ((checkpoint.result = 'SEARCH_EXHAUSTED_UNRESOLVED' AND checkpoint.created_at_ms <= ?)
           OR (settlement.state = 'CLOSED_UNRESOLVED' AND settlement.created_at_ms <= ?))
       ORDER BY checkpoint.checkpoint_id`,
      revisionId,
      cutAtMs,
      cutAtMs,
    );
    return foldJudgmentEvidenceSummary({
      revisionId,
      ordinal,
      standardPayloadDigest: standard.canonical_digest,
      situations: delivered,
      requirements: payload.evidenceRequirements.map((_, requirementOrdinal) => {
        const gap = gaps.get(requirementOrdinal);
        return {
          ordinal: requirementOrdinal,
          gapId: gap?.gap_id ?? null,
          gapGeneration: gap?.generation ?? null,
          gapState: gap?.state ?? null,
          sourceCutDigest: gap?.source_cut_digest ?? null,
        };
      }),
      evidenceSpanIds: evidence.map((row) => row.evidence_span_id),
      signals: signals.map((row) => ({ signalId: row.signal_id, kind: row.kind })),
      failureRefs: failures.map((row) => row.checkpoint_id),
    });
  }

  save(checkpointId: string, summary: JudgmentEvidenceSummary, nowMs: number): void {
    this.db.run(
      `INSERT INTO cg_judgment_evidence_summaries
       (checkpoint_id, judgment_revision_id, summary_json, canonical_digest, created_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      checkpointId,
      summary.revisionId,
      canonicalJsonScj1(summary),
      summary.canonicalDigest,
      nowMs,
    );
  }
}
