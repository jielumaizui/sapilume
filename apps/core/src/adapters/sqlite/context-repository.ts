import { randomUUID } from 'node:crypto';
import { ContextStateCorrupt } from '../../modules/context/context.js';
import type {
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackItem,
  ContextPackSnapshot,
  ContextRepository,
  ContextSuggestionEvidenceIssue,
  PreparedContextPack,
  RetrievalTrace,
} from '../../modules/context/context-contract.js';
import { retrievalExecutionReceiptsAreConsistent } from '../../modules/context/context-contract.js';
import {
  type EvidenceAnswer,
  EvidenceAnswerReasonCodeSchema,
  EvidenceAnswerRetrievalModeSchema,
  EvidenceAnswerSchema,
  evidenceAnswerRetrievalMode,
} from '../../modules/context/evidence-answer-contract.js';
import { retrievalEligibilityPredicate } from '../../modules/context/retrieval-eligibility-sql.js';
import { canonicalRetrievalRerankReceiptJson, parseRetrievalRerankReceiptJson } from '../../modules/context/retrieval-rerank-receipt.js';
import { canonicalRetrievalVectorReceiptJson, parseRetrievalVectorReceiptJson } from '../../modules/context/retrieval-vector-receipt.js';
import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SqliteDatabase } from './database.js';

function evidenceReceiptShapeIsValid(state: ContextPackItem['evidenceState'], spans: ContextPackItem['evidenceSpans']): boolean {
  return state === 'PACKAGED' ? spans.length >= 1 : spans.length === 0;
}

function hasZeroBasedOrdinals(rows: readonly { readonly ordinal: number }[]): boolean {
  return rows.every((row, index) => row.ordinal === index);
}

function validateEvidenceAnswer(value: unknown, retrievalTrace: RetrievalTrace, items: readonly ContextPackItem[]): EvidenceAnswer {
  const parsed = EvidenceAnswerSchema.safeParse(value);
  if (!parsed.success) throw new ContextStateCorrupt();
  const answer = parsed.data;
  if (answer.kind === 'EVIDENCE_LIST_ONLY') return answer;
  if (answer.retrievalMode !== evidenceAnswerRetrievalMode(retrievalTrace)) {
    throw new ContextStateCorrupt();
  }
  if (answer.kind === 'ANSWER') {
    const evidenceSpanIds = new Set(items.flatMap(({ evidenceSpans }) => evidenceSpans.map(({ evidenceSpanId }) => evidenceSpanId)));
    if (answer.claims.some(({ evidenceSpanIds: citations }) => citations.some((evidenceSpanId) => !evidenceSpanIds.has(evidenceSpanId)))) {
      throw new ContextStateCorrupt();
    }
  }
  return answer;
}

/** Context persistence plus its atomic final reads from canonical owner facts. */
export class SqliteContextRepository implements ContextRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  finalRecheck(prepared: PreparedContextPack, committedAtMs: number): 'OK' | 'INDEX_STALE' | 'REJECTED' {
    const cognitionWatermark = Number(prepared.cognitionWatermark);
    const deletionGeneration = this.db.get<{ deletion_generation: number }>(
      `SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
    )?.deletion_generation;
    if (deletionGeneration !== prepared.retrievalTrace.deletionGeneration) return 'INDEX_STALE';
    const permissionGeneration = this.db.get<{ current_generation: number }>(
      `SELECT current_generation FROM dl_data_use_generations
       WHERE use_kind = 'CONTEXT_DELIVERY'`,
    )?.current_generation;
    if (permissionGeneration !== prepared.request.contextPermissionGeneration) return 'REJECTED';
    // Owner-direct recheck: the exact receiving-Agent grant must still be
    // current. The use-wide generation fence above detects any grant-set
    // change; a still-granted row need not have been created by that change.
    const grants = this.db.all<{ scope_json: string }>(
      `SELECT scope_json FROM dl_data_use_grants
       WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'
         AND user_id = ?`,
      prepared.request.userId,
    );
    const requestScope = exactDataUseScope({ agent: prepared.request.agentRegistrationId });
    if (!grants.some((row) => dataUseGrantCovers('CONTEXT_DELIVERY', parseDataUseScopeJson(row.scope_json), requestScope))) return 'REJECTED';
    const owner = this.db.get<{ watermark: number; context_watermark: number }>(`SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1`);
    if (
      owner === undefined ||
      !Number.isSafeInteger(cognitionWatermark) ||
      owner.watermark !== cognitionWatermark ||
      owner.context_watermark !== prepared.contextWatermark
    )
      return 'INDEX_STALE';
    if (prepared.items.length === 0) return 'OK';
    const refs = JSON.stringify(
      prepared.items.map((item) => ({
        cognitionId: item.cognitionId,
        revisionId: item.revisionId,
      })),
    );
    const counts = this.db.get<{ current_count: number; eligible_count: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN
           cognition.current_revision_id = revision.cognitive_revision_id
           AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
           THEN 1 ELSE 0 END), 0) AS current_count,
         COALESCE(SUM(CASE WHEN ${retrievalEligibilityPredicate(true)}
           THEN 1 ELSE 0 END), 0) AS eligible_count
       FROM json_each(?) AS requested
       JOIN cg_cognitions AS cognition
         ON cognition.cognition_id = json_extract(requested.value, '$.cognitionId')
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = json_extract(requested.value, '$.revisionId')
        AND revision.cognition_id = cognition.cognition_id
       LEFT JOIN cg_delivery_exceptions AS exception
         ON exception.cognition_id = cognition.cognition_id
        AND exception.agent_registration_id = ?`,
      committedAtMs,
      committedAtMs,
      refs,
      prepared.request.agentRegistrationId,
    );
    if (counts?.current_count !== prepared.items.length) return 'INDEX_STALE';
    return counts.eligible_count === prepared.items.length ? 'OK' : 'REJECTED';
  }

  persist(prepared: PreparedContextPack): void {
    const cognitionWatermark = Number(prepared.cognitionWatermark);
    if (
      !Number.isSafeInteger(cognitionWatermark) ||
      cognitionWatermark < 0 ||
      prepared.retrievalTrace.cognitionWatermark !== prepared.cognitionWatermark ||
      prepared.retrievalTrace.contextWatermark !== prepared.contextWatermark ||
      prepared.retrievalTrace.evaluatedAtMs !== prepared.evaluatedAtMs ||
      prepared.retrievalTrace.eligibilityDigest === null ||
      !/^[0-9a-f]{64}$/u.test(prepared.retrievalTrace.eligibilityDigest) ||
      prepared.retrievalTrace.deletionGeneration === null ||
      prepared.retrievalTrace.rejectionCounts === null ||
      !retrievalExecutionReceiptsAreConsistent(prepared.retrievalTrace)
    ) {
      throw new ContextStateCorrupt();
    }
    if (prepared.items.some((item) => item.evidenceState !== 'PACKAGED' || !evidenceReceiptShapeIsValid(item.evidenceState, item.evidenceSpans))) {
      throw new ContextStateCorrupt();
    }
    const evidenceAnswer = validateEvidenceAnswer(prepared.evidenceAnswer, prepared.retrievalTrace, prepared.items);
    this.db.run(
      `INSERT INTO ct_context_packs (
         pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id,
         connector_installation_id, agent_session_generation, native_session_id,
         native_turn_id, context_permission_generation, deletion_generation_observed,
         cognition_watermark, renderer_version, rendered_content, truncated,
         evaluated_at_ms, created_at_ms, evidence_answer_state,
         evidence_answer_reason_code, evidence_qualification_id,
         evidence_binding_digest, evidence_retrieval_mode, evidence_permission_id,
         evidence_permission_generation
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      prepared.packId,
      prepared.packIdentity,
      prepared.requestIdentity,
      prepared.runId,
      prepared.request.exposureId,
      prepared.request.agentRegistrationId,
      prepared.request.connectorInstallationId,
      prepared.request.agentSessionGeneration,
      prepared.request.nativeSessionId,
      prepared.request.nativeTurnId,
      prepared.request.contextPermissionGeneration,
      prepared.request.deletionGenerationObserved,
      cognitionWatermark,
      prepared.rendererVersion,
      prepared.renderedContent,
      prepared.truncated ? 1 : 0,
      prepared.evaluatedAtMs,
      Date.now(),
      evidenceAnswer.kind,
      evidenceAnswer.kind === 'ANSWER' ? null : evidenceAnswer.reasonCode,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.qualificationId,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.bindingDigest,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.retrievalMode,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.permissionId,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.permissionGeneration,
    );
    this.db.run(
      `INSERT INTO ct_context_retrieval_traces (
         pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
         eligibility_digest, deletion_generation, eligible_count,
         rejection_counts_json, lexical_candidate_count, lexical_state,
         vector_candidate_count, vector_state, vector_receipt_json,
         relation_candidate_count, relation_state,
         rerank_candidate_count, rerank_state, rerank_receipt_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      prepared.packId,
      prepared.retrievalTrace.evaluatedAtMs,
      Number(prepared.retrievalTrace.cognitionWatermark),
      prepared.retrievalTrace.contextWatermark,
      prepared.retrievalTrace.eligibilityDigest,
      prepared.retrievalTrace.deletionGeneration,
      prepared.retrievalTrace.eligibleCount,
      JSON.stringify(prepared.retrievalTrace.rejectionCounts),
      prepared.retrievalTrace.lexicalCandidateCount,
      prepared.retrievalTrace.lexicalState,
      prepared.retrievalTrace.vectorCandidateCount,
      prepared.retrievalTrace.vectorState,
      prepared.retrievalTrace.vectorReceipt === null ? null : canonicalRetrievalVectorReceiptJson(prepared.retrievalTrace.vectorReceipt),
      prepared.retrievalTrace.relationCandidateCount,
      prepared.retrievalTrace.relationState,
      prepared.retrievalTrace.rerankCandidateCount,
      prepared.retrievalTrace.rerankState,
      prepared.retrievalTrace.rerankReceipt === null ? null : canonicalRetrievalRerankReceiptJson(prepared.retrievalTrace.rerankReceipt),
    );
    for (const [ordinal, item] of prepared.items.entries()) {
      this.db.run(
        `INSERT INTO ct_context_pack_items (
           pack_id, ordinal, cognition_id, cognitive_revision_id, cognition_type,
           statement, applicability_summary, allowed_influence_json, temporal_summary,
           uncertainty, conflict_notice, provenance_health, inclusion_codes_json,
           evidence_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        prepared.packId,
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
        this.db.run(
          `INSERT INTO ct_context_pack_evidence_spans (
             pack_id, item_ordinal, evidence_ordinal, evidence_span_id,
             source_revision_id, source_id, revision_seq, fragment_ordinal,
             evidence_role, link_role, link_ordinal, start_utf8_byte,
             end_utf8_byte, quote_sha256, line_start, line_end
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          prepared.packId,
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
    if (evidenceAnswer.kind === 'ANSWER') {
      for (const [claimOrdinal, claim] of evidenceAnswer.claims.entries()) {
        this.db.run(
          `INSERT INTO ct_context_evidence_answer_claims (
             pack_id, claim_ordinal, claim_text
           ) VALUES (?, ?, ?)`,
          prepared.packId,
          claimOrdinal,
          claim.text,
        );
        for (const [citationOrdinal, evidenceSpanId] of claim.evidenceSpanIds.entries()) {
          this.db.run(
            `INSERT INTO ct_context_evidence_answer_citations (
               pack_id, claim_ordinal, citation_ordinal, evidence_span_id
             ) VALUES (?, ?, ?, ?)`,
            prepared.packId,
            claimOrdinal,
            citationOrdinal,
            evidenceSpanId,
          );
        }
      }
    }
    const sourceIds = new Set(prepared.items.flatMap(({ evidenceSpans }) => evidenceSpans.map(({ sourceId }) => sourceId)));
    for (const sourceId of [...sourceIds].sort()) {
      this.db.run(`INSERT INTO ct_context_pack_sources (pack_id, source_id) VALUES (?, ?)`, prepared.packId, sourceId);
    }
    for (const decision of prepared.decisions) {
      this.db.run(
        `INSERT INTO ct_context_decisions (
           decision_id, pack_id, cognition_id, cognitive_revision_id, outcome,
           reason_codes_json, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        prepared.packId,
        decision.cognitionId,
        decision.revisionId,
        decision.outcome,
        JSON.stringify(decision.reasonCodes),
        prepared.evaluatedAtMs,
      );
    }
  }

  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null {
    const row = this.db.get<{ pack_identity: string; rendered_content: string; truncated: number }>(
      `SELECT pack_identity, rendered_content, truncated FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ?
         AND invalidated_at_ms IS NULL AND legacy = 0`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    return row === undefined
      ? null
      : {
          packIdentity: row.pack_identity,
          content: row.rendered_content,
          truncated: row.truncated === 1,
        };
  }

  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null {
    const pack = this.db.get<{ pack_id: string; truncated: number }>(
      `SELECT pack_id, truncated FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ? AND invalidated_at_ms IS NULL`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    if (pack === undefined) return null;
    const counts = this.db.get<{ included: number; excluded: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN outcome = 'INCLUDED' THEN 1 ELSE 0 END), 0) AS included,
         COALESCE(SUM(CASE WHEN outcome = 'EXCLUDED' THEN 1 ELSE 0 END), 0) AS excluded
       FROM ct_context_decisions WHERE pack_id = ?`,
      pack.pack_id,
    );
    const reasons = this.db
      .all<{ reason_codes_json: string }>(
        `SELECT reason_codes_json FROM ct_context_decisions
       WHERE pack_id = ? ORDER BY created_at_ms, decision_id LIMIT 16`,
        pack.pack_id,
      )
      .flatMap((row) => JSON.parse(row.reason_codes_json) as string[]);
    return {
      packId: pack.pack_id,
      includedCount: counts?.included ?? 0,
      excludedCount: counts?.excluded ?? 0,
      truncated: pack.truncated === 1,
      reasonCodes: [...new Set(reasons)].slice(0, 16),
    };
  }

  suggestionEvidenceIssue(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextSuggestionEvidenceIssue | null {
    const pack = this.db.get<{ pack_id: string }>(
      `SELECT pack_id FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ? AND invalidated_at_ms IS NULL`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    if (pack === undefined) return null;
    const conflict = this.db.get<{ conflict_notice: string }>(
      `SELECT conflict_notice FROM ct_context_pack_items
       WHERE pack_id = ? AND conflict_notice IS NOT NULL
       ORDER BY ordinal LIMIT 1`,
      pack.pack_id,
    );
    if (conflict !== undefined) return { packId: pack.pack_id, detailCode: conflict.conflict_notice };
    const provenance = this.db.get<{ provenance_health: 'DEGRADED' | 'MISSING' }>(
      `SELECT provenance_health FROM ct_context_pack_items
       WHERE pack_id = ? AND provenance_health != 'HEALTHY'
       ORDER BY CASE provenance_health WHEN 'MISSING' THEN 0 ELSE 1 END, ordinal LIMIT 1`,
      pack.pack_id,
    );
    if (provenance !== undefined) {
      return { packId: pack.pack_id, detailCode: provenance.provenance_health === 'MISSING' ? 'PROVENANCE_MISSING' : 'PROVENANCE_DEGRADED' };
    }
    const excluded = this.db.get<{ reason_codes_json: string }>(
      `SELECT reason_codes_json FROM ct_context_decisions
       WHERE pack_id = ? AND outcome = 'EXCLUDED'
       ORDER BY created_at_ms, decision_id LIMIT 1`,
      pack.pack_id,
    );
    if (excluded === undefined) return null;
    try {
      const reasons: unknown = JSON.parse(excluded.reason_codes_json);
      if (!Array.isArray(reasons) || typeof reasons[0] !== 'string') throw new ContextStateCorrupt();
      return { packId: pack.pack_id, detailCode: reasons[0] };
    } catch (error) {
      if (error instanceof ContextStateCorrupt) throw error;
      throw new ContextStateCorrupt();
    }
  }

  readExplanation(packId: string): ContextPackExplanation | null {
    const pack = this.db.get<{
      pack_id: string;
      pack_identity: string;
      run_id: string;
      native_turn_id: string;
      truncated: number;
      evaluated_at_ms: number;
      trace_evaluated_at_ms: number;
      trace_cognition_watermark: number;
      trace_context_watermark: number;
      eligibility_digest: string | null;
      deletion_generation: number | null;
      eligible_count: number;
      rejection_counts_json: string | null;
      lexical_candidate_count: number;
      lexical_state: ContextPackExplanation['retrievalTrace']['lexicalState'];
      vector_candidate_count: number;
      vector_state: ContextPackExplanation['retrievalTrace']['vectorState'];
      vector_receipt_json: string | null;
      relation_candidate_count: number;
      relation_state: ContextPackExplanation['retrievalTrace']['relationState'];
      rerank_candidate_count: number;
      rerank_state: ContextPackExplanation['retrievalTrace']['rerankState'];
      rerank_receipt_json: string | null;
      evidence_answer_state: 'ANSWER' | 'ABSTAIN' | 'EVIDENCE_LIST_ONLY' | 'UNAVAILABLE_HISTORICAL';
      evidence_answer_reason_code: string | null;
      evidence_qualification_id: string | null;
      evidence_binding_digest: string | null;
      evidence_retrieval_mode: string | null;
      evidence_permission_id: string | null;
      evidence_permission_generation: number | null;
    }>(
      `SELECT pack.pack_id, pack.pack_identity, pack.run_id, pack.native_turn_id,
              pack.truncated, pack.evaluated_at_ms,
              trace.evaluated_at_ms AS trace_evaluated_at_ms,
              trace.cognition_watermark AS trace_cognition_watermark,
              trace.context_watermark AS trace_context_watermark,
              trace.eligibility_digest, trace.deletion_generation,
              trace.eligible_count, trace.rejection_counts_json,
              trace.lexical_candidate_count, trace.lexical_state,
              trace.vector_candidate_count, trace.vector_state, trace.vector_receipt_json,
              trace.relation_candidate_count, trace.relation_state,
              trace.rerank_candidate_count, trace.rerank_state, trace.rerank_receipt_json,
              pack.evidence_answer_state, pack.evidence_answer_reason_code,
              pack.evidence_qualification_id, pack.evidence_binding_digest,
              pack.evidence_retrieval_mode, pack.evidence_permission_id,
              pack.evidence_permission_generation
       FROM ct_context_packs AS pack
       JOIN ct_context_retrieval_traces AS trace ON trace.pack_id = pack.pack_id
       WHERE pack.pack_id = ? AND pack.invalidated_at_ms IS NULL`,
      packId,
    );
    if (pack === undefined) return null;
    const itemRows = this.db.all<{
      ordinal: number;
      cognition_id: string;
      cognitive_revision_id: string;
      cognition_type: string;
      statement: string;
      applicability_summary: string;
      allowed_influence_json: string;
      temporal_summary: string;
      uncertainty: number;
      conflict_notice: string | null;
      provenance_health: 'HEALTHY' | 'DEGRADED' | 'MISSING';
      inclusion_codes_json: string;
      evidence_state: ContextPackItem['evidenceState'];
    }>(
      `SELECT ordinal, cognition_id, cognitive_revision_id, cognition_type, statement,
              applicability_summary, allowed_influence_json, temporal_summary,
              uncertainty, conflict_notice, provenance_health, inclusion_codes_json,
              evidence_state
       FROM ct_context_pack_items WHERE pack_id = ? ORDER BY ordinal`,
      pack.pack_id,
    );
    if (!hasZeroBasedOrdinals(itemRows)) throw new ContextStateCorrupt();
    const evidenceByItem = new Map<number, ContextPackItem['evidenceSpans'][number][]>();
    for (const row of this.db.all<{
      item_ordinal: number;
      evidence_ordinal: number;
      evidence_span_id: string;
      source_revision_id: string;
      source_id: string;
      revision_seq: number;
      fragment_ordinal: number;
      evidence_role: ContextPackItem['evidenceSpans'][number]['role'];
      link_role: ContextPackItem['evidenceSpans'][number]['linkRole'];
      link_ordinal: number;
      start_utf8_byte: number;
      end_utf8_byte: number;
      quote_sha256: string;
      line_start: number | null;
      line_end: number | null;
    }>(
      `SELECT item_ordinal, evidence_ordinal, evidence_span_id, source_revision_id, source_id,
              revision_seq, fragment_ordinal, evidence_role, link_role,
              link_ordinal, start_utf8_byte, end_utf8_byte, quote_sha256,
              line_start, line_end
       FROM ct_context_pack_evidence_spans
       WHERE pack_id = ? ORDER BY item_ordinal, evidence_ordinal`,
      pack.pack_id,
    )) {
      const spans = evidenceByItem.get(row.item_ordinal) ?? [];
      if (row.evidence_ordinal !== spans.length) throw new ContextStateCorrupt();
      spans.push({
        evidenceSpanId: row.evidence_span_id,
        sourceRevisionId: row.source_revision_id,
        sourceId: row.source_id,
        revisionSeq: row.revision_seq,
        fragmentOrdinal: row.fragment_ordinal,
        role: row.evidence_role,
        linkRole: row.link_role,
        linkOrdinal: row.link_ordinal,
        startUtf8Byte: row.start_utf8_byte,
        endUtf8Byte: row.end_utf8_byte,
        quoteSha256: row.quote_sha256,
        lineStart: row.line_start,
        lineEnd: row.line_end,
      });
      evidenceByItem.set(row.item_ordinal, spans);
    }
    for (const row of itemRows) {
      if (!evidenceReceiptShapeIsValid(row.evidence_state, evidenceByItem.get(row.ordinal) ?? [])) throw new ContextStateCorrupt();
    }
    const items = new Map<string, ContextPackItem>(
      itemRows.map((row) => [
        row.cognitive_revision_id,
        {
          cognitionId: row.cognition_id,
          revisionId: row.cognitive_revision_id,
          type: row.cognition_type as ContextPackItem['type'],
          applicabilitySummary: row.applicability_summary,
          statement: row.statement,
          allowedInfluence: JSON.parse(row.allowed_influence_json) as ContextPackItem['allowedInfluence'],
          temporalSummary: row.temporal_summary,
          uncertainty: row.uncertainty,
          conflictNotice: row.conflict_notice,
          provenanceHealth: row.provenance_health,
          evidenceState: row.evidence_state,
          evidenceSpans: evidenceByItem.get(row.ordinal) ?? [],
          inclusionCodes: JSON.parse(row.inclusion_codes_json) as ContextPackItem['inclusionCodes'],
        },
      ]),
    );
    const decisions = this.db
      .all<{
        cognition_id: string | null;
        cognitive_revision_id: string | null;
        outcome: 'INCLUDED' | 'EXCLUDED';
        reason_codes_json: string;
      }>(
        `SELECT cognition_id, cognitive_revision_id, outcome, reason_codes_json
       FROM ct_context_decisions WHERE pack_id = ? ORDER BY created_at_ms, decision_id`,
        pack.pack_id,
      )
      .map((row) => ({
        cognitionId: row.cognition_id,
        revisionId: row.cognitive_revision_id,
        outcome: row.outcome,
        reasonCodes: JSON.parse(row.reason_codes_json) as ContextPackExplanation['decisions'][number]['reasonCodes'],
        item: row.cognitive_revision_id === null ? null : (items.get(row.cognitive_revision_id) ?? null),
      }));
    const retrievalTrace: ContextPackExplanation['retrievalTrace'] = {
      evaluatedAtMs: pack.trace_evaluated_at_ms,
      cognitionWatermark: String(pack.trace_cognition_watermark),
      contextWatermark: pack.trace_context_watermark,
      eligibilityDigest: pack.eligibility_digest,
      deletionGeneration: pack.deletion_generation,
      eligibleCount: pack.eligible_count,
      rejectionCounts:
        pack.rejection_counts_json === null
          ? null
          : (JSON.parse(pack.rejection_counts_json) as NonNullable<ContextPackExplanation['retrievalTrace']['rejectionCounts']>),
      lexicalCandidateCount: pack.lexical_candidate_count,
      lexicalState: pack.lexical_state,
      vectorCandidateCount: pack.vector_candidate_count,
      vectorState: pack.vector_state,
      vectorReceipt: pack.vector_receipt_json === null ? null : parseRetrievalVectorReceiptJson(pack.vector_receipt_json),
      relationCandidateCount: pack.relation_candidate_count,
      relationState: pack.relation_state,
      rerankCandidateCount: pack.rerank_candidate_count,
      rerankState: pack.rerank_state,
      rerankReceipt: pack.rerank_receipt_json === null ? null : parseRetrievalRerankReceiptJson(pack.rerank_receipt_json),
    };
    const storedEvidenceAnswer = this.readEvidenceAnswer(pack);
    const historical = storedEvidenceAnswer.kind === 'UNAVAILABLE_HISTORICAL';
    if (!historical && !retrievalExecutionReceiptsAreConsistent(retrievalTrace)) {
      throw new ContextStateCorrupt();
    }
    const evidenceAnswer = historical ? storedEvidenceAnswer : validateEvidenceAnswer(storedEvidenceAnswer, retrievalTrace, [...items.values()]);
    return {
      packId: pack.pack_id,
      packIdentity: pack.pack_identity,
      runId: pack.run_id,
      nativeTurnId: pack.native_turn_id,
      evaluatedAtMs: pack.evaluated_at_ms,
      status: 'FROZEN',
      truncated: pack.truncated === 1,
      retrievalTrace,
      evidenceAnswer,
      selectedDecision: null,
      decisions,
    };
  }

  private readEvidenceAnswer(pack: {
    readonly pack_id: string;
    readonly evidence_answer_state: 'ANSWER' | 'ABSTAIN' | 'EVIDENCE_LIST_ONLY' | 'UNAVAILABLE_HISTORICAL';
    readonly evidence_answer_reason_code: string | null;
    readonly evidence_qualification_id: string | null;
    readonly evidence_binding_digest: string | null;
    readonly evidence_retrieval_mode: string | null;
    readonly evidence_permission_id: string | null;
    readonly evidence_permission_generation: number | null;
  }): ContextPackExplanation['evidenceAnswer'] {
    if (pack.evidence_answer_state === 'UNAVAILABLE_HISTORICAL') {
      if (
        pack.evidence_answer_reason_code !== null ||
        pack.evidence_qualification_id !== null ||
        pack.evidence_binding_digest !== null ||
        pack.evidence_retrieval_mode !== null ||
        pack.evidence_permission_id !== null ||
        pack.evidence_permission_generation !== null
      )
        throw new ContextStateCorrupt();
      return { kind: 'UNAVAILABLE_HISTORICAL' };
    }
    if (pack.evidence_answer_state === 'EVIDENCE_LIST_ONLY') {
      const reason = EvidenceAnswerReasonCodeSchema.safeParse(pack.evidence_answer_reason_code);
      if (
        !reason.success ||
        pack.evidence_qualification_id !== null ||
        pack.evidence_binding_digest !== null ||
        pack.evidence_retrieval_mode !== null ||
        pack.evidence_permission_id !== null ||
        pack.evidence_permission_generation !== null
      )
        throw new ContextStateCorrupt();
      return {
        kind: 'EVIDENCE_LIST_ONLY',
        reasonCode: reason.data,
      };
    }
    if (
      pack.evidence_qualification_id === null ||
      pack.evidence_binding_digest === null ||
      pack.evidence_retrieval_mode === null ||
      pack.evidence_permission_id === null ||
      pack.evidence_permission_generation === null
    )
      throw new ContextStateCorrupt();
    const retrievalMode = EvidenceAnswerRetrievalModeSchema.safeParse(pack.evidence_retrieval_mode);
    if (!retrievalMode.success || !/^[0-9a-f]{64}$/u.test(pack.evidence_binding_digest) || pack.evidence_permission_generation < 1)
      throw new ContextStateCorrupt();
    const receipt = {
      qualificationId: pack.evidence_qualification_id,
      bindingDigest: pack.evidence_binding_digest,
      retrievalMode: retrievalMode.data,
      permissionId: pack.evidence_permission_id,
      permissionGeneration: pack.evidence_permission_generation,
    };
    if (pack.evidence_answer_state === 'ABSTAIN') {
      if (pack.evidence_answer_reason_code !== 'INSUFFICIENT_EVIDENCE') throw new ContextStateCorrupt();
      return { kind: 'ABSTAIN', reasonCode: 'INSUFFICIENT_EVIDENCE', ...receipt };
    }
    if (pack.evidence_answer_reason_code !== null) throw new ContextStateCorrupt();
    const claimRows = this.db.all<{ claim_ordinal: number; claim_text: string }>(
      `SELECT claim_ordinal, claim_text FROM ct_context_evidence_answer_claims
       WHERE pack_id = ? ORDER BY claim_ordinal`,
      pack.pack_id,
    );
    if (!hasZeroBasedOrdinals(claimRows.map(({ claim_ordinal }) => ({ ordinal: claim_ordinal })))) {
      throw new ContextStateCorrupt();
    }
    const claims = claimRows.map((claim) => {
      const citationRows = this.db.all<{ citation_ordinal: number; evidence_span_id: string }>(
        `SELECT citation_ordinal, evidence_span_id FROM ct_context_evidence_answer_citations
         WHERE pack_id = ? AND claim_ordinal = ? ORDER BY citation_ordinal`,
        pack.pack_id,
        claim.claim_ordinal,
      );
      if (!hasZeroBasedOrdinals(citationRows.map(({ citation_ordinal }) => ({ ordinal: citation_ordinal })))) {
        throw new ContextStateCorrupt();
      }
      return {
        text: claim.claim_text,
        evidenceSpanIds: citationRows.map(({ evidence_span_id }) => evidence_span_id),
      };
    });
    if (claims.length === 0 || claims.some((claim) => claim.evidenceSpanIds.length === 0)) {
      throw new ContextStateCorrupt();
    }
    return { kind: 'ANSWER', claims, ...receipt };
  }

  findLatestPackForCognition(cognitionId: string): string | null {
    return (
      this.db.get<{ pack_id: string }>(
        `SELECT pack.pack_id FROM ct_context_packs AS pack
       WHERE pack.invalidated_at_ms IS NULL AND EXISTS (
         SELECT 1 FROM ct_context_decisions AS decision
         WHERE decision.pack_id = pack.pack_id AND decision.cognition_id = ?
       )
       ORDER BY pack.created_at_ms DESC, pack.pack_id DESC LIMIT 1`,
        cognitionId,
      )?.pack_id ?? null
    );
  }

  countPacksForRun(runId: string): number {
    return this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs WHERE run_id = ?', runId)?.count ?? 0;
  }

  deletePacksForRunBatch(runId: string, limit: number): { readonly deleted: number; readonly complete: boolean } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 3) throw new ContextStateCorrupt();
    const deleted = this.db.run(
      `DELETE FROM ct_context_packs WHERE pack_id IN (
         SELECT pack_id FROM ct_context_packs WHERE run_id = ? ORDER BY pack_id LIMIT ?
       )`,
      runId,
      limit,
    ).changes;
    return { deleted, complete: this.countPacksForRun(runId) === 0 };
  }

  invalidateSource(sourceId: string, nowMs: number): number {
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO ct_work_receipts (
           receipt_id, receipt_kind, pack_id, state, due_at_ms, created_at_ms, completed_at_ms
         )
         SELECT 'source-invalidation:' || pack.pack_id, 'SOURCE_INVALIDATION',
                pack.pack_id, 'completed', ?, ?, ?
         FROM ct_context_pack_sources AS source
         JOIN ct_context_packs AS pack ON pack.pack_id = source.pack_id
         WHERE source.source_id = ? AND pack.invalidated_at_ms IS NULL`,
        nowMs,
        nowMs,
        nowMs,
        sourceId,
      );
      return this.db.run(
        `UPDATE ct_context_packs
         SET invalidated_at_ms = ?, invalidation_reason = 'SOURCE_DELETED'
         WHERE invalidated_at_ms IS NULL AND pack_id IN (
           SELECT pack_id FROM ct_context_pack_sources WHERE source_id = ?
         )`,
        nowMs,
        sourceId,
      ).changes;
    });
  }

  purgeExpired(cutoffMs: number): number {
    return this.db.run('DELETE FROM ct_context_packs WHERE created_at_ms < ?', cutoffMs).changes;
  }
}
