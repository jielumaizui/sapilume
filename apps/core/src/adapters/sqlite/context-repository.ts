import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { ContextStateCorrupt } from '../../modules/context/context.js';
import type {
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackSnapshot,
  ContextQueryBinding,
  ContextRepository,
  ContextSuggestionEvidenceIssue,
  LiveRetrievalTrace,
  PreparedContextPack,
} from '../../modules/context/context-contract.js';
import { retrievalExecutionReceiptsAreConsistent } from '../../modules/context/context-contract.js';
import { retrievalEligibilityPredicate } from '../../modules/context/retrieval-eligibility-sql.js';
import { persistDecisionSupportFrame } from './context-repository-decision-support.js';
import { canonicalRetrievalRerankReceiptJson } from '../../modules/context/retrieval-rerank-receipt.js';
import { canonicalRetrievalVectorReceiptJson } from '../../modules/context/retrieval-vector-receipt.js';
import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SqliteDatabase } from './database.js';
import { bindLiveQuery, readControlledEvaluationQuery, readEvaluationQuery } from './context-query-binding-repository.js';
import { SqliteContextModelCallFacts } from './context-model-call-facts.js';
import { SqliteContextExplanationReader, evidenceReceiptShapeIsValid, validateEvidenceAnswer } from './context-repository-explanation.js';

/** Context persistence plus its atomic final reads from canonical owner facts. */
export class SqliteContextRepository implements ContextRepository {
  recoverInterruptedRoutePrepares(): number {
    return this.db.run('DELETE FROM ct_model_route_inflight').changes;
  }

  beginModelRoutePrepare(exposureId: string, profileId: string, generation: number, nowMs: number): void {
    this.db.run(
      `INSERT INTO ct_model_route_inflight (exposure_id, profile_id, profile_generation, started_at_ms)
       VALUES (?, ?, ?, ?)`,
      exposureId,
      profileId,
      generation,
      nowMs,
    );
  }

  endModelRoutePrepare(exposureId: string): void {
    this.db.run('DELETE FROM ct_model_route_inflight WHERE exposure_id = ?', exposureId);
  }
  private readonly modelFacts: SqliteContextModelCallFacts;

  constructor(private readonly db: SqliteDatabase) {
    this.modelFacts = new SqliteContextModelCallFacts(db);
  }

  modelCallSent(input: Parameters<ContextRepository['modelCallSent']>[0]): void {
    this.modelFacts.sent(input);
  }

  modelCallSettled(input: Parameters<ContextRepository['modelCallSettled']>[0]): void {
    this.modelFacts.settled(input);
  }

  recoverInterruptedModelCalls(nowMs: number): number {
    return this.modelFacts.recoverInterrupted(nowMs);
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  recordDecisionRender(input: {
    readonly packId: string;
    readonly blockId: string;
    readonly rendererGeneration: number;
    readonly renderedAtMs: number;
  }): 'RECORDED' | 'ALREADY_RECORDED' | 'NOT_CURRENT' {
    return this.db.transaction(() => {
      const frame = this.db.get<{ block_id: string; receipt_block_id: string | null }>(
        `SELECT frame.block_id, receipt.block_id AS receipt_block_id
         FROM ct_p5_decision_frames AS frame
         JOIN ct_context_packs AS pack ON pack.pack_id = frame.pack_id
         LEFT JOIN ct_p5_render_receipts AS receipt ON receipt.pack_id = frame.pack_id
         WHERE frame.pack_id = ? AND pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > ?`,
        input.packId,
        input.renderedAtMs,
      );
      if (frame === undefined || frame.block_id === null || frame.block_id !== input.blockId) return 'NOT_CURRENT';
      if (frame.receipt_block_id !== null) return frame.receipt_block_id === input.blockId ? 'ALREADY_RECORDED' : 'NOT_CURRENT';
      this.db.run(
        `INSERT INTO ct_p5_render_receipts (pack_id, block_id, surface_subject, renderer_generation, rendered_at_ms)
         VALUES (?, ?, 'RUN_INSPECTOR', ?, ?)`,
        input.packId,
        input.blockId,
        input.rendererGeneration,
        input.renderedAtMs,
      );
      return 'RECORDED';
    });
  }

  bindLiveQuery(input: { runId: string; nativeTurnId: string; taskText: string; currentCwd: string | null }): ContextQueryBinding {
    return bindLiveQuery(this.db, input);
  }

  validateFeedbackItems(input: {
    runIds: readonly string[];
    items: readonly { packId: string | null; cognitiveRevisionId: string; judgment: string }[];
  }): boolean {
    if (input.items.length > 3 || input.runIds.length < 1 || input.runIds.length > 20) return false;
    return input.items.every((item) => {
      if (item.packId === null) {
        return (
          item.judgment === 'NEEDED_NOT_PROVIDED' &&
          this.db.get(`SELECT 1 FROM cg_revisions WHERE cognitive_revision_id = ? AND lifecycle_state = 'ACTIVE'`, item.cognitiveRevisionId) !== undefined
        );
      }
      const pack = this.db.get<{ run_id: string }>(
        `SELECT pack.run_id FROM ct_context_packs AS pack
         JOIN ct_context_pack_items AS item ON item.pack_id = pack.pack_id
         WHERE pack.pack_id = ? AND item.cognitive_revision_id = ?
           AND pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > ?`,
        item.packId,
        item.cognitiveRevisionId,
        Date.now(),
      );
      return pack !== undefined && input.runIds.includes(pack.run_id) && item.judgment !== 'NEEDED_NOT_PROVIDED';
    });
  }

  listEvaluationQaFrames(
    nowMs: number,
    limit: number,
  ): readonly {
    readonly packId: string;
    readonly runId: string;
    readonly expiresAtMs: number;
    readonly createdAtMs: number;
  }[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('CONTEXT_EVALUATION_QA_LIMIT_INVALID');
    return this.db.all<{ packId: string; runId: string; expiresAtMs: number; createdAtMs: number }>(
      `SELECT pack.pack_id AS packId, pack.run_id AS runId,
              frame.expires_at_ms AS expiresAtMs, pack.created_at_ms AS createdAtMs
       FROM ct_context_selection_frames AS frame
       JOIN ct_context_packs AS pack ON pack.pack_id = frame.pack_id
       WHERE pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > ? AND frame.expires_at_ms > ?
         AND pack.evidence_answer_state IN ('ANSWER', 'ABSTAIN')
       ORDER BY pack.created_at_ms DESC, pack.pack_id DESC LIMIT ?`,
      nowMs,
      nowMs,
      limit,
    );
  }

  readSamePoolFrame(packId: string, nowMs: number) {
    const row = this.db.get<{
      run_id: string;
      expires_at_ms: number;
      evidence_answer_state: string;
      evidence_answer_reason_code: string | null;
      rendered_content: string;
      metadata_json: string;
      vector_state: LiveRetrievalTrace['vectorState'];
      rerank_state: LiveRetrievalTrace['rerankState'];
    }>(
      `SELECT pack.run_id, pack.expires_at_ms, pack.evidence_answer_state, pack.rendered_content,
              pack.evidence_answer_reason_code, frame.metadata_json,
              trace.vector_state, trace.rerank_state
       FROM ct_context_packs AS pack
       JOIN ct_context_selection_frames AS frame ON frame.pack_id = pack.pack_id
       JOIN ct_context_retrieval_traces AS trace ON trace.pack_id = pack.pack_id
       WHERE pack.pack_id = ? AND pack.invalidated_at_ms IS NULL
         AND pack.expires_at_ms > ? AND frame.expires_at_ms > ?`,
      packId,
      nowMs,
      nowMs,
    );
    if (row === undefined) return null;
    const metadata = JSON.parse(row.metadata_json) as {
      candidates: Array<{
        cognitionId: string;
        revisionId: string;
        lineChars: number;
        protected: boolean;
        selected: boolean;
      }>;
      maxItems: number;
      outputBudgetChars: number;
      qaListOnlyByUserChoice?: boolean;
    };
    if (
      !Array.isArray(metadata.candidates) ||
      metadata.candidates.length > 80 ||
      !Number.isSafeInteger(metadata.maxItems) ||
      !Number.isSafeInteger(metadata.outputBudgetChars) ||
      (metadata.qaListOnlyByUserChoice !== undefined && typeof metadata.qaListOnlyByUserChoice !== 'boolean')
    ) {
      throw new ContextStateCorrupt();
    }
    const evidenceSources = this.db.all<{ sourceId: string; sourceRevisionId: string }>(
      `SELECT DISTINCT revision.source_id AS sourceId, link.source_revision_id AS sourceRevisionId
       FROM cg_revision_evidence AS link
       JOIN se_source_revisions AS revision ON revision.source_revision_id = link.source_revision_id
       JOIN json_each(?) AS candidate ON candidate.value = link.cognitive_revision_id
       ORDER BY sourceId, sourceRevisionId`,
      JSON.stringify(metadata.candidates.map((candidate) => candidate.revisionId)),
    );
    return {
      runId: row.run_id,
      expiresAtMs: row.expires_at_ms,
      evidenceAnswerKind: row.evidence_answer_state,
      evidenceAnswerReasonCode: row.evidence_answer_reason_code,
      qaListOnlyByUserChoice: metadata.qaListOnlyByUserChoice ?? false,
      vectorState: row.vector_state,
      rerankState: row.rerank_state,
      renderedContent: row.rendered_content,
      evidenceSources,
      candidates: metadata.candidates.map(({ cognitionId, revisionId, lineChars, protected: protectedItem, selected }) => ({
        cognitionId,
        revisionId,
        lineChars,
        protected: protectedItem,
        selected,
      })),
      maxItems: metadata.maxItems,
      outputBudgetChars: metadata.outputBudgetChars,
    };
  }

  readEvaluationQuery(packId: string, nowMs: number) {
    return readEvaluationQuery(this.db, packId, nowMs);
  }

  readControlledEvaluationQuery(input: Parameters<ContextRepository['readControlledEvaluationQuery']>[0], nowMs: number) {
    return readControlledEvaluationQuery(this.db, input, nowMs);
  }

  packIdForIdentity(packIdentity: string, runId: string): string | null {
    return (
      this.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE pack_identity = ? AND run_id = ?', packIdentity, runId)?.pack_id ?? null
    );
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
    const checkedRefs = [
      ...new Map([
        ...(prepared.selectionFrame?.candidates ?? prepared.items).map(
          (item) => [item.revisionId, { cognitionId: item.cognitionId, revisionId: item.revisionId }] as const,
        ),
        ...(prepared.decisionSupport?.block?.standards ?? []).map(
          (item) => [item.revisionId, { cognitionId: item.cognitionId, revisionId: item.revisionId }] as const,
        ),
        ...[...(prepared.decisionSupport?.block?.challengeItems ?? []), ...(prepared.decisionSupport?.block?.supportItems ?? [])].map(
          (item) => [item.evidenceRevisionId, { cognitionId: item.evidenceCognitionId, revisionId: item.evidenceRevisionId }] as const,
        ),
      ]).values(),
    ];
    if (checkedRefs.length === 0) return 'OK';
    const refs = JSON.stringify(
      checkedRefs.map((item) => ({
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
    if (counts?.current_count !== checkedRefs.length) return 'INDEX_STALE';
    return counts.eligible_count === checkedRefs.length ? 'OK' : 'REJECTED';
  }

  persist(prepared: PreparedContextPack, retentionDays = 30): void {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 30) throw new ContextStateCorrupt();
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
    const createdAtMs = Date.now();
    this.db.run(
      `INSERT INTO ct_context_packs (
         pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id,
         connector_installation_id, agent_session_generation, native_session_id,
         native_turn_id, context_permission_generation, deletion_generation_observed,
         cognition_watermark, renderer_version, rendered_content, truncated,
         evaluated_at_ms, created_at_ms, expires_at_ms, evidence_answer_state,
         evidence_answer_reason_code, evidence_qualification_id,
         evidence_binding_digest, evidence_retrieval_mode, evidence_permission_id,
         evidence_permission_generation
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      createdAtMs,
      createdAtMs + retentionDays * 86_400_000,
      evidenceAnswer.kind,
      evidenceAnswer.kind === 'ANSWER' ? null : evidenceAnswer.reasonCode,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.qualificationId,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.bindingDigest,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.retrievalMode,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.permissionId,
      evidenceAnswer.kind === 'EVIDENCE_LIST_ONLY' ? null : evidenceAnswer.permissionGeneration,
    );
    persistDecisionSupportFrame(this.db, prepared);
    if (prepared.selectionFrame !== undefined) {
      if (prepared.selectionFrame.candidates.length > 80) throw new ContextStateCorrupt();
      const { queryBinding, ...metadata } = prepared.selectionFrame;
      const metadataJson = JSON.stringify(metadata);
      const queryBindingJson = JSON.stringify(queryBinding);
      if (Buffer.byteLength(metadataJson, 'utf8') + Buffer.byteLength(queryBindingJson, 'utf8') > 32_768) throw new ContextStateCorrupt();
      this.db.run(
        `INSERT INTO ct_context_selection_frames (pack_id, metadata_json, query_binding_json, expires_at_ms)
         VALUES (?, ?, ?, ?)`,
        prepared.packId,
        metadataJson,
        queryBindingJson,
        createdAtMs + retentionDays * 86_400_000,
      );
    }
    this.db.run(
      `INSERT INTO ct_work_receipts (receipt_id, receipt_kind, pack_id, state, due_at_ms, created_at_ms)
       VALUES (?, 'PACK_EXPIRY', ?, 'pending', ?, ?)`,
      `pack-expiry:${prepared.packId}`,
      prepared.packId,
      createdAtMs + retentionDays * 86_400_000,
      createdAtMs,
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
         AND invalidated_at_ms IS NULL AND legacy = 0 AND expires_at_ms > ?`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
      Date.now(),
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
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ?
         AND invalidated_at_ms IS NULL AND expires_at_ms > ?`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
      Date.now(),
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
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ?
         AND invalidated_at_ms IS NULL AND expires_at_ms > ?`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
      Date.now(),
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
    return new SqliteContextExplanationReader(this.db).readExplanation(packId);
  }

  findLatestPackForCognition(cognitionId: string): string | null {
    return (
      this.db.get<{ pack_id: string }>(
        `SELECT pack.pack_id FROM ct_context_packs AS pack
       WHERE pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > ? AND EXISTS (
         SELECT 1 FROM ct_context_decisions AS decision
         WHERE decision.pack_id = pack.pack_id AND decision.cognition_id = ?
       )
       ORDER BY pack.created_at_ms DESC, pack.pack_id DESC LIMIT 1`,
        Date.now(),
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

  tightenRetentionDays(days: number): void {
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new ContextStateCorrupt();
    this.db.run(
      `UPDATE ct_context_packs
       SET expires_at_ms = created_at_ms + ? * 86400000
       WHERE expires_at_ms > created_at_ms + ? * 86400000`,
      days,
      days,
    );
    this.db.run(
      `UPDATE ct_context_selection_frames
       SET expires_at_ms = (SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ct_context_selection_frames.pack_id)
       WHERE expires_at_ms > (SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ct_context_selection_frames.pack_id)`,
    );
    this.db.run(
      `UPDATE ct_work_receipts SET due_at_ms = (
         SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ct_work_receipts.pack_id
       ) WHERE receipt_kind = 'PACK_EXPIRY' AND state = 'pending'
         AND due_at_ms > (SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ct_work_receipts.pack_id)`,
    );
  }

  claimDuePackExpiry(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.db.transaction(() => {
      this.modelFacts.purgeExpired(nowMs, 100);
      const rows = this.db.all<{ receipt_id: string; pack_id: string }>(
        `SELECT receipt_id, pack_id FROM ct_work_receipts
         WHERE receipt_kind = 'PACK_EXPIRY' AND state = 'pending' AND due_at_ms <= ?
           AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
         ORDER BY due_at_ms, receipt_id LIMIT ?`,
        nowMs,
        nowMs,
        Math.min(limit, 3),
      );
      return rows.map((row) => {
        const token = randomUUID();
        this.db.run(
          `UPDATE ct_work_receipts SET claim_token = ?, lease_until_ms = ?, attempts = attempts + 1
           WHERE receipt_id = ? AND state = 'pending'`,
          token,
          nowMs + 30_000,
          row.receipt_id,
        );
        return { ownerId: 'context-pack-expiry', workId: row.pack_id, claimToken: token, leaseUntilMs: nowMs + 30_000, deadlineMs: nowMs + 30_000 };
      });
    });
  }

  recoverPackExpiryClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE ct_work_receipts SET claim_token = NULL, lease_until_ms = NULL
       WHERE receipt_kind = 'PACK_EXPIRY' AND state = 'pending'
         AND claim_token IS NOT NULL AND lease_until_ms <= ?`,
      nowMs,
    ).changes;
  }

  renewPackExpiry(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE ct_work_receipts SET lease_until_ms = ?
       WHERE receipt_id = ? AND claim_token = ? AND state = 'pending' AND lease_until_ms > ?`,
        leaseUntilMs,
        `pack-expiry:${claim.workId}`,
        claim.claimToken,
        Date.now(),
      ).changes === 1
    );
  }

  completePackExpiry(claim: OwnerWorkClaim): void {
    this.db.transaction(() => {
      const receipt = this.db.get<{ pack_id: string; due_at_ms: number }>(
        `SELECT pack_id, due_at_ms FROM ct_work_receipts
         WHERE receipt_id = ? AND claim_token = ? AND state = 'pending' AND lease_until_ms > ?`,
        `pack-expiry:${claim.workId}`,
        claim.claimToken,
        Date.now(),
      );
      if (receipt === undefined || receipt.pack_id !== claim.workId || receipt.due_at_ms > Date.now()) {
        throw new ContextStateCorrupt();
      }
      const deleted = this.db.run('DELETE FROM ct_context_packs WHERE pack_id = ? AND expires_at_ms <= ?', claim.workId, Date.now()).changes;
      if (deleted !== 1) throw new ContextStateCorrupt();
    });
  }

  failPackExpiry(claim: OwnerWorkClaim, errorCode: string): void {
    this.db.run(
      `UPDATE ct_work_receipts SET claim_token = NULL, lease_until_ms = NULL,
         due_at_ms = ?, last_error_code = ?
       WHERE receipt_id = ? AND claim_token = ? AND state = 'pending'`,
      Date.now() + 5_000,
      errorCode,
      `pack-expiry:${claim.workId}`,
      claim.claimToken,
    );
  }

  purgeExpired(nowMs: number): number {
    const packsRemoved = this.db.run(
      `DELETE FROM ct_context_packs WHERE pack_id IN (
         SELECT pack_id FROM ct_context_packs
         WHERE expires_at_ms <= ? ORDER BY expires_at_ms, pack_id LIMIT 3
       )`,
      nowMs,
    ).changes;
    this.modelFacts.purgeExpired(nowMs, 100);
    return packsRemoved;
  }
}
