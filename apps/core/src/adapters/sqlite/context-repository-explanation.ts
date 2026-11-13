import { z } from 'zod';
import type { ContextPackExplanation, ContextPackItem, RetrievalTrace } from '../../modules/context/context-contract.js';
import { retrievalExecutionReceiptsAreConsistent } from '../../modules/context/context-contract.js';
import { ContextStateCorrupt } from '../../modules/context/context-errors.js';
import {
  type DecisionSupportExplanation,
  DecisionSupportExplanationSchema,
  DecisionSupportFrameSchema,
} from '../../modules/context/decision-support-receipt.js';
import {
  type EvidenceAnswer,
  EvidenceAnswerReasonCodeSchema,
  EvidenceAnswerRetrievalModeSchema,
  EvidenceAnswerSchema,
  evidenceAnswerRetrievalMode,
} from '../../modules/context/evidence-answer-contract.js';
import { parseRetrievalRerankReceiptJson } from '../../modules/context/retrieval-rerank-receipt.js';
import { parseRetrievalVectorReceiptJson } from '../../modules/context/retrieval-vector-receipt.js';
import { ModelInputPermissionSchema } from '../../modules/data-lifecycle/model-input-permission.js';
import type { SqliteDatabase } from './database.js';

const AgentFrameDeliverySchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            revisionId: z.string().min(1),
            selected: z.boolean(),
            renderedLine: z.boolean(),
            usedForQa: z.boolean(),
          })
          .passthrough(),
      )
      .max(80),
  })
  .passthrough();

const WorkshopFrameSchema = z
  .object({
    maxItems: z.number().min(1).max(20),
    outputBudgetChars: z.number().min(256).max(2200),
    evaluatedAtMs: z.number(),
    cognitionWatermark: z.string().min(1),
    contextWatermark: z.number(),
    rendererVersion: z.string().min(1),
  })
  .strict();
const WorkshopQueryBindingSchema = z
  .object({
    kind: z.literal('WORKSHOP_EXACT_SOURCE'),
    commandId: z.string().min(1),
    problemId: z.string().min(1),
    executionId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    inputCutDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    queryTruncated: z.boolean(),
    termsVersion: z.string().min(1),
  })
  .strict();

function frameJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ContextStateCorrupt();
  }
}

function hasIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readConsumer(pack: {
  readonly consumer_kind: string;
  readonly run_id: string | null;
  readonly native_turn_id: string | null;
  readonly command_id: string | null;
  readonly problem_id: string | null;
  readonly execution_id: string | null;
}) {
  if (
    pack.consumer_kind === 'AGENT_RUN' &&
    hasIdentity(pack.run_id) &&
    hasIdentity(pack.native_turn_id) &&
    pack.command_id === null &&
    pack.problem_id === null &&
    pack.execution_id === null
  ) {
    return {
      consumerKind: 'AGENT_RUN' as const,
      runId: pack.run_id,
      nativeTurnId: pack.native_turn_id,
      commandId: null,
      problemId: null,
      executionId: null,
    };
  }
  if (
    pack.consumer_kind === 'WORKSHOP_ANALYSIS' &&
    pack.run_id === null &&
    pack.native_turn_id === null &&
    hasIdentity(pack.command_id) &&
    hasIdentity(pack.problem_id) &&
    hasIdentity(pack.execution_id)
  ) {
    return {
      consumerKind: 'WORKSHOP_ANALYSIS' as const,
      runId: null,
      nativeTurnId: null,
      commandId: pack.command_id,
      problemId: pack.problem_id,
      executionId: pack.execution_id,
    };
  }
  throw new ContextStateCorrupt();
}

export function evidenceReceiptShapeIsValid(state: ContextPackItem['evidenceState'], spans: ContextPackItem['evidenceSpans']): boolean {
  return state === 'PACKAGED' ? spans.length >= 1 : spans.length === 0;
}

function hasZeroBasedOrdinals(rows: readonly { readonly ordinal: number }[]): boolean {
  return rows.every((row, index) => row.ordinal === index);
}

export function validateEvidenceAnswer(value: unknown, retrievalTrace: RetrievalTrace, items: readonly ContextPackItem[]): EvidenceAnswer {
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

export class SqliteContextExplanationReader {
  constructor(private readonly db: SqliteDatabase) {}

  readExplanation(packId: string): ContextPackExplanation | null {
    const pack = this.db.get<{
      pack_id: string;
      pack_identity: string;
      consumer_kind: string;
      run_id: string | null;
      native_turn_id: string | null;
      command_id: string | null;
      problem_id: string | null;
      execution_id: string | null;
      truncated: number;
      evaluated_at_ms: number;
      cognition_watermark: number;
      renderer_version: string;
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
      evidence_input_permissions_json: string | null;
      rendered_content: string;
    }>(
      `SELECT pack.pack_id, pack.pack_identity, pack.consumer_kind, pack.command_id, pack.problem_id, pack.execution_id, pack.run_id, pack.native_turn_id,
              pack.truncated, pack.evaluated_at_ms, pack.cognition_watermark, pack.renderer_version,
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
              pack.evidence_permission_generation, pack.evidence_input_permissions_json, pack.rendered_content
       FROM ct_context_packs AS pack
       JOIN ct_context_retrieval_traces AS trace ON trace.pack_id = pack.pack_id
       WHERE pack.pack_id = ? AND pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > ?`,
      packId,
      Date.now(),
    );
    if (pack === undefined) return null;
    const consumer = readConsumer(pack);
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
    const frameRow = this.db.get<{ consumer_kind: string; metadata_json: string; query_binding_json: string }>(
      `SELECT consumer_kind, metadata_json, query_binding_json FROM ct_context_selection_frames
       WHERE pack_id = ? AND expires_at_ms > ?`,
      pack.pack_id,
      Date.now(),
    );
    let frameDelivery = new Map<string, { renderedLine: boolean; usedForQa: boolean }>();
    if (frameRow !== undefined) {
      if (frameRow.consumer_kind !== consumer.consumerKind) throw new ContextStateCorrupt();
      if (consumer.consumerKind === 'WORKSHOP_ANALYSIS') {
        const frame = WorkshopFrameSchema.safeParse(frameJson(frameRow.metadata_json));
        const binding = WorkshopQueryBindingSchema.safeParse(frameJson(frameRow.query_binding_json));
        if (
          !frame.success ||
          !binding.success ||
          frame.data.evaluatedAtMs !== pack.evaluated_at_ms ||
          frame.data.evaluatedAtMs !== pack.trace_evaluated_at_ms ||
          frame.data.cognitionWatermark !== String(pack.cognition_watermark) ||
          frame.data.cognitionWatermark !== String(pack.trace_cognition_watermark) ||
          frame.data.contextWatermark !== pack.trace_context_watermark ||
          frame.data.rendererVersion !== pack.renderer_version ||
          items.size > Math.ceil(frame.data.maxItems) ||
          Buffer.byteLength(pack.rendered_content, 'utf8') > frame.data.outputBudgetChars ||
          binding.data.commandId !== consumer.commandId ||
          binding.data.problemId !== consumer.problemId ||
          binding.data.executionId !== consumer.executionId
        ) {
          throw new ContextStateCorrupt();
        }
      } else {
        const parsed = AgentFrameDeliverySchema.safeParse(frameJson(frameRow.metadata_json));
        if (!parsed.success) throw new ContextStateCorrupt();
        frameDelivery = new Map(
          parsed.data.candidates
            .filter((candidate) => candidate.selected)
            .map((candidate) => [candidate.revisionId, { renderedLine: candidate.renderedLine, usedForQa: candidate.usedForQa }]),
        );
        if (frameDelivery.size !== items.size || [...items.keys()].some((revisionId) => !frameDelivery.has(revisionId))) throw new ContextStateCorrupt();
      }
    }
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
        delivery: row.cognitive_revision_id === null || frameRow === undefined ? null : (frameDelivery.get(row.cognitive_revision_id) ?? null),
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
    const decisionSupport = consumer.consumerKind === 'AGENT_RUN' ? this.readDecisionSupport({ ...pack, run_id: consumer.runId }) : undefined;
    return {
      packId: pack.pack_id,
      packIdentity: pack.pack_identity,
      ...consumer,
      evaluatedAtMs: pack.evaluated_at_ms,
      status: 'FROZEN',
      truncated: pack.truncated === 1,
      retrievalTrace,
      evidenceAnswer,
      selectedDecision: null,
      decisions,
      ...(decisionSupport === undefined ? {} : { decisionSupport }),
    };
  }

  private readDecisionSupport(pack: {
    readonly pack_id: string;
    readonly pack_identity: string;
    readonly run_id: string;
    readonly rendered_content: string;
  }): DecisionSupportExplanation | undefined {
    const row = this.db.get<{ receipt_json: string; block_id: string | null; block_start: number | null; block_length: number | null }>(
      'SELECT receipt_json, block_id, block_start, block_length FROM ct_p5_decision_frames WHERE pack_id = ?',
      pack.pack_id,
    );
    if (row === undefined) return undefined;
    const frame = DecisionSupportFrameSchema.safeParse(JSON.parse(row.receipt_json));
    if (!frame.success) throw new ContextStateCorrupt();
    const block =
      row.block_id === null
        ? null
        : {
            blockId: row.block_id,
            content: pack.rendered_content.slice(row.block_start!, row.block_start! + row.block_length!),
          };
    if (
      (block === null) !== (frame.data.reason !== 'INCLUDED') ||
      (block !== null &&
        (row.block_start === null ||
          row.block_length === null ||
          block.content.length !== row.block_length ||
          row.block_start + row.block_length !== pack.rendered_content.length ||
          !block.content.startsWith('Sapilume decision support:')))
    ) {
      throw new ContextStateCorrupt();
    }
    const handoffReported =
      this.db.get(
        `SELECT 1 FROM ar_context_delivery_results
       WHERE run_id = ? AND context_pack_identity = ? AND handoff = 'REPORTED' LIMIT 1`,
        pack.run_id,
        pack.pack_identity,
      ) !== undefined;
    const rendered = this.db.get<{ block_id: string; rendered_at_ms: number }>(
      'SELECT block_id, rendered_at_ms FROM ct_p5_render_receipts WHERE pack_id = ?',
      pack.pack_id,
    );
    if (rendered !== undefined && rendered.block_id !== row.block_id) throw new ContextStateCorrupt();
    const explanation = DecisionSupportExplanationSchema.safeParse({
      frame: frame.data,
      block,
      presentation: {
        packIncluded: block !== null,
        handoffReported,
        renderConfirmed: rendered !== undefined,
        renderedAtMs: rendered?.rendered_at_ms ?? null,
      },
    });
    if (!explanation.success) throw new ContextStateCorrupt();
    return explanation.data;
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
    readonly evidence_input_permissions_json: string | null;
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
      ...(pack.evidence_input_permissions_json === null
        ? {}
        : { inputPermissions: ModelInputPermissionSchema.array().min(1).max(256).parse(JSON.parse(pack.evidence_input_permissions_json)) }),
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
}
