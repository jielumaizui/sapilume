import { z } from 'zod';

export const DecisionSupportEnvelopeScopeSchema = z
  .object({
    maxCadence: z.enum(['QUIET', 'NORMAL']),
    maxExpressionDepth: z.enum(['COMPACT', 'EXPANDED']),
    allowAutoActivationWithinEnvelope: z.boolean(),
    interventionBudgetRevisionRef: z.literal(1),
  })
  .strict();
export type DecisionSupportEnvelopeScope = z.infer<typeof DecisionSupportEnvelopeScopeSchema>;

export const DecisionSupportAutomationEnvelopeSchema = DecisionSupportEnvelopeScopeSchema.extend({
  envelopeId: z.string().uuid(),
  userId: z.string().min(1),
  generation: z.number().int().positive(),
  approvedPayloadDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  explicitUserApprovalEvidenceRef: z.string().min(1),
  approvalCommandId: z.string().min(1).max(256),
  approvedAtMs: z.number().int().nonnegative(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
}).strict();
export type DecisionSupportAutomationEnvelope = z.infer<typeof DecisionSupportAutomationEnvelopeSchema>;

export const ApproveDecisionSupportEnvelopeSchema = z
  .object({
    commandId: z.string().min(1).max(256),
    approvalText: z
      .string()
      .min(1)
      .max(4_000)
      .refine((text) => text.trim().length > 0),
    scope: DecisionSupportEnvelopeScopeSchema,
    expectedGeneration: z.number().int().nonnegative(),
    expectedP5Revision: z.number().int().nonnegative(),
    expectedDecisionSupportRevision: z.number().int().nonnegative(),
  })
  .strict();
export type ApproveDecisionSupportEnvelope = z.infer<typeof ApproveDecisionSupportEnvelopeSchema>;

export const DEFAULT_DECISION_SUPPORT_ENVELOPE_SCOPE: DecisionSupportEnvelopeScope = {
  maxCadence: 'QUIET',
  maxExpressionDepth: 'COMPACT',
  allowAutoActivationWithinEnvelope: false,
  interventionBudgetRevisionRef: 1,
};
