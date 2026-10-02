import { z } from 'zod';
import {
  EvidenceAnswerModelIdentityKindSchema,
  EvidenceAnswerSchema,
  EvidenceQaQualificationStatusSchema,
  evidenceAnswerRetrievalMode,
} from '../../../modules/context/evidence-answer-contract.js';
import { RetrievalTraceResponseSchema } from './retrieval-trace.js';
import { DecisionSupportExplanationSchema } from '../../../modules/context/decision-support-receipt.js';

const ContextReasonCodeViewSchema = z.enum([
  'INCLUDED_APPLICABILITY_MATCH',
  'INCLUDED_TEMPORAL_MATCH',
  'INCLUDED_TASK_RELEVANT',
  'INCLUDED_USER_DIRECTIVE_PRIORITY',
  'INCLUDED_JUDGMENT_SUPPORT',
  'EXCLUDED_APPLICABILITY_MISMATCH',
  'EXCLUDED_NOT_YET_EFFECTIVE',
  'EXCLUDED_TEMPORALLY_EXPIRED',
  'EXCLUDED_RETRACTED',
  'EXCLUDED_DATA_INELIGIBLE',
  'EXCLUDED_SOURCE_DELETED',
  'EXCLUDED_INFLUENCE_NOT_APPLICABLE',
  'EXCLUDED_LOW_RELEVANCE',
  'EXCLUDED_TRUNCATED_BY_BUDGET',
  'EXCLUDED_PROTECTED_BUDGET',
  'EXCLUDED_JUDGMENT_LANE',
  'TYPE_CAP_APPLIED',
  'DUPLICATE_REINFORCED',
  'SOURCE_ROLE_LIMIT_APPLIED',
  'QUERY_TRUNCATED',
]);

export const ContextEvidenceSpanResponseSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    revisionSeq: z.number().int().positive(),
    fragmentOrdinal: z.number().int().nonnegative(),
    role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND']),
    linkRole: z.enum(['BASIS', 'COMMENT', 'CONTEXT', 'RELATION']),
    linkOrdinal: z.number().int().nonnegative(),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().positive(),
    quoteSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    lineStart: z.number().int().positive().nullable(),
    lineEnd: z.number().int().positive().nullable(),
  })
  .strict()
  .refine(
    (span) =>
      span.endUtf8Byte > span.startUtf8Byte && (span.lineStart === null ? span.lineEnd === null : span.lineEnd !== null && span.lineEnd >= span.lineStart),
  );

export const PackagedContextEvidenceSpansResponseSchema = z.array(ContextEvidenceSpanResponseSchema).min(1);

export const EvidenceAnswerResponseSchema = EvidenceAnswerSchema;

const ContextPackItemCoreResponseSchema = z.object({
  cognitionId: z.string().min(1),
  cognitiveRevisionId: z.string().min(1),
  statement: z.string().min(1),
  type: z.string().min(1),
  applicabilitySummary: z.string(),
  allowedInfluence: z.array(z.string().min(1)),
  temporalSummary: z.string(),
  uncertainty: z.number().min(0).max(1),
  provenanceHealth: z.enum(['HEALTHY', 'DEGRADED', 'MISSING']),
});

const ContextPackItemResponseSchema = z.discriminatedUnion('evidenceState', [
  ContextPackItemCoreResponseSchema.extend({
    evidenceState: z.literal('PACKAGED'),
    evidenceSpans: PackagedContextEvidenceSpansResponseSchema,
  }).strict(),
  ContextPackItemCoreResponseSchema.extend({
    evidenceState: z.literal('UNAVAILABLE_HISTORICAL'),
    evidenceSpans: z.array(ContextEvidenceSpanResponseSchema).length(0),
  }).strict(),
]);

const ContextExplanationDecisionResponseSchema = z
  .object({
    cognitionId: z.string().min(1).nullable(),
    cognitiveRevisionId: z.string().min(1).nullable(),
    outcome: z.enum(['INCLUDED', 'EXCLUDED']),
    reasonCodes: z.array(ContextReasonCodeViewSchema).min(1).max(16),
    item: ContextPackItemResponseSchema.nullable(),
    delivery: z.object({ renderedLine: z.boolean(), usedForQa: z.boolean() }).strict().nullable().optional(),
  })
  .strict();

const ContextPackExplanationDetailsSchema = z
  .object({
    packId: z.string().min(1),
    packIdentity: z.string().min(1),

    evaluatedAtMs: z.number().int().nonnegative(),
    status: z.enum(['FROZEN', 'HISTORICAL_DECISION_UNAVAILABLE']),
    truncated: z.boolean(),
    retrievalTrace: RetrievalTraceResponseSchema,
    evidenceAnswer: z.union([EvidenceAnswerResponseSchema, z.object({ kind: z.literal('UNAVAILABLE_HISTORICAL') }).strict()]),
    selectedDecision: ContextExplanationDecisionResponseSchema.nullable(),
    decisions: z.array(ContextExplanationDecisionResponseSchema).max(100),
    decisionSupport: DecisionSupportExplanationSchema.optional(),
  })
  .strict();
export const ContextPackExplanationResponseSchema = z
  .discriminatedUnion('consumerKind', [
    ContextPackExplanationDetailsSchema.extend({
      consumerKind: z.literal('AGENT_RUN'),
      runId: z.string().min(1),
      nativeTurnId: z.string().min(1),
      commandId: z.null(),
      problemId: z.null(),
      executionId: z.null(),
    }).strict(),
    ContextPackExplanationDetailsSchema.extend({
      consumerKind: z.literal('WORKSHOP_ANALYSIS'),
      runId: z.null(),
      nativeTurnId: z.null(),
      commandId: z.string().min(1),
      problemId: z.string().min(1),
      executionId: z.string().min(1),
    }).strict(),
  ])
  .superRefine((explanation, context) => {
    if (
      explanation.selectedDecision !== null &&
      !explanation.decisions.some((decision) => JSON.stringify(decision) === JSON.stringify(explanation.selectedDecision))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['selectedDecision'],
        message: 'selected decision is absent from the complete frozen Context decisions',
      });
    }
    if (explanation.status === 'HISTORICAL_DECISION_UNAVAILABLE' && explanation.selectedDecision !== null) {
      context.addIssue({
        code: 'custom',
        path: ['selectedDecision'],
        message: 'historically unavailable decision must not have a selected projection',
      });
    }
    if (
      explanation.evidenceAnswer.kind !== 'EVIDENCE_LIST_ONLY' &&
      explanation.evidenceAnswer.kind !== 'UNAVAILABLE_HISTORICAL' &&
      explanation.evidenceAnswer.retrievalMode !== evidenceAnswerRetrievalMode(explanation.retrievalTrace)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['evidenceAnswer', 'retrievalMode'],
        message: 'answer retrieval mode does not match the frozen trace',
      });
    }
    if (explanation.evidenceAnswer.kind !== 'ANSWER') return;
    const evidenceSpanIds = new Set(
      explanation.decisions.flatMap(({ item }) => (item?.evidenceState === 'PACKAGED' ? item.evidenceSpans.map(({ evidenceSpanId }) => evidenceSpanId) : [])),
    );
    for (const [claimIndex, claim] of explanation.evidenceAnswer.claims.entries()) {
      for (const [citationIndex, evidenceSpanId] of claim.evidenceSpanIds.entries()) {
        if (!evidenceSpanIds.has(evidenceSpanId))
          context.addIssue({
            code: 'custom',
            path: ['evidenceAnswer', 'claims', claimIndex, 'evidenceSpanIds', citationIndex],
            message: 'answer citation is absent from the frozen Context evidence',
          });
      }
    }
  });
export type ContextPackExplanationResponse = z.infer<typeof ContextPackExplanationResponseSchema>;

export const ContextRenderReceiptCommandSchema = z
  .object({
    blockId: z.string().regex(/^[a-f0-9]{64}$/u),
    rendererGeneration: z.number().int().positive(),
  })
  .strict();
export const ContextRenderReceiptResponseSchema = z.object({ state: z.enum(['RECORDED', 'ALREADY_RECORDED']) }).strict();
export type ContextRenderReceiptCommand = z.infer<typeof ContextRenderReceiptCommandSchema>;
export type ContextRenderReceiptResponse = z.infer<typeof ContextRenderReceiptResponseSchema>;

export const EvidenceAnswerQualificationStatusResponseSchema = EvidenceQaQualificationStatusSchema;
export type EvidenceAnswerQualificationStatusResponse = z.infer<typeof EvidenceAnswerQualificationStatusResponseSchema>;

export const EvidenceAnswerQualificationCommandSchema = z
  .object({
    modelIdentityKind: EvidenceAnswerModelIdentityKindSchema,
  })
  .strict();
export { TaskQueryInterpretationSchema } from '../../../modules/context/task-query-model.js';
