import { z } from 'zod';
import { DECISION_SITUATION_INTERPRETER_VERSION, DECISION_SUPPORT_RENDERER_VERSION, DECISION_SUPPORT_SELECTOR_VERSION } from './decision-support-versions.js';

const HexDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const RelationEvidenceRef = z
  .object({
    kind: z.enum(['SUPPORT', 'CHALLENGE']),
    targetRevisionId: z.string().min(1),
    relationId: z.string().min(1),
    evidenceCognitionId: z.string().min(1),
    evidenceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    requirementOrdinal: z.number().int().nonnegative().nullable(),
  })
  .strict();
const UserCounterexampleRef = z
  .object({
    kind: z.literal('CHALLENGE'),
    targetRevisionId: z.string().min(1),
    signalId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    requirementOrdinal: z.null(),
  })
  .strict();
const EvidenceRef = z.union([RelationEvidenceRef, UserCounterexampleRef]);

export const DecisionSupportFrameSchema = z
  .object({
    situation: z
      .object({
        kind: z.enum(['DECISION', 'REVIEW', 'NONE']),
        gateResult: z.enum(['ELIGIBLE_EXPLICIT', 'INELIGIBLE']),
        cueSpans: z
          .array(z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive(), text: z.string().min(1).max(32) }).strict())
          .max(4),
        exclusionReasons: z.array(z.string().min(1).max(64)).max(8),
        inputDigest: HexDigest,
        interpreterVersion: z.literal(DECISION_SITUATION_INTERPRETER_VERSION),
      })
      .strict(),
    reason: z.enum([
      'INELIGIBLE_SITUATION',
      'NO_STRUCTURED_MATCH',
      'MATERIAL_CHALLENGE_UNAVAILABLE',
      'QUIET_NO_MATERIAL_NEED',
      'DECISION_SUPPORT_OUTPUT_BUDGET',
      'INCLUDED',
      'DISABLED_BY_USER',
      'P5_UNAVAILABLE',
      'POLICY_CHANGED',
      'STANDARD_STALE',
      'BUDGET_EXHAUSTED',
    ]),
    shortlistRevisionIds: z.array(z.string().min(1)).max(5),
    selectorVersion: z.literal(DECISION_SUPPORT_SELECTOR_VERSION),
    rendererVersion: z.literal(DECISION_SUPPORT_RENDERER_VERSION),
    budgetChars: z.number().int().nonnegative(),
    outputBudgetChars: z.number().int().positive(),
    maxItems: z.number().int().positive(),
    p5Revision: z.number().int().nonnegative(),
    decisionSupportRevision: z.number().int().nonnegative(),
    deliveryPolicy: z
      .object({
        cadence: z.enum(['QUIET', 'NORMAL']),
        expressionDepth: z.enum(['COMPACT', 'EXPANDED']),
        candidateId: z.string().min(1).nullable(),
        evaluationId: z.string().min(1).nullable(),
        policyRevision: z.number().int().nonnegative(),
        bundleDigest: HexDigest.nullable(),
        targetDigest: HexDigest,
      })
      .strict()
      .nullable()
      .optional(),
    requestLineageRef: z.string().min(1).optional(),
    standards: z
      .array(
        z
          .object({
            cognitionId: z.string().min(1),
            revisionId: z.string().min(1),
            situationEvidenceKey: HexDigest.optional(),
            eligibility: z.literal('ELIGIBLE'),
            baseMaturity: z.enum(['ESTABLISHED', 'TENTATIVE']),
            contested: z.boolean(),
            reviewDue: z.boolean(),
          })
          .strict(),
      )
      .max(2),
    supportItems: z.array(EvidenceRef).max(3),
    challengeItems: z.array(EvidenceRef).max(3),
    challengeTruncation: z
      .object({ reason: z.literal('CHALLENGE_TRUNCATED'), remainingCount: z.number().int().positive() })
      .strict()
      .nullable()
      .optional(),
    missingConditions: z
      .array(
        z
          .object({
            targetRevisionId: z.string().min(1),
            evidenceGapId: z.string().min(1),
            requirementOrdinal: z.number().int().nonnegative(),
            generation: z.number().int().positive(),
          })
          .strict(),
      )
      .max(3),
  })
  .strict()
  .superRefine((receipt, ctx) => {
    if (receipt.supportItems.length + receipt.challengeItems.length > 3)
      ctx.addIssue({ code: 'custom', path: ['supportItems'], message: 'shared exact evidence budget exceeded' });
    if (receipt.budgetChars > Math.floor(receipt.outputBudgetChars / 4))
      ctx.addIssue({ code: 'custom', path: ['budgetChars'], message: 'decision budget exceeds total cap' });
  });
export type DecisionSupportFrame = z.infer<typeof DecisionSupportFrameSchema>;

export const DecisionSupportExplanationSchema = z
  .object({
    frame: DecisionSupportFrameSchema,
    block: z
      .object({ blockId: HexDigest, content: z.string().min(1).max(550) })
      .strict()
      .nullable(),
    presentation: z
      .object({
        packIncluded: z.boolean(),
        handoffReported: z.boolean(),
        renderConfirmed: z.boolean(),
        renderedAtMs: z.number().int().nonnegative().nullable(),
      })
      .strict(),
  })
  .strict();
export type DecisionSupportExplanation = z.infer<typeof DecisionSupportExplanationSchema>;
