import { z } from 'zod';

const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
const PublicQuestion = z.string().trim().min(8).max(240);

export const ExternalEvidenceQueryPlanPayloadSchema = z
  .object({
    planId: z.string().uuid(),
    planGeneration: z.literal(1),
    parentPlanRef: z.null(),
    gapId: z.string().uuid(),
    gapGeneration: z.number().int().positive(),
    causalRootRef: z.string().min(1).max(512),
    autoSearchDepth: z.literal(0),
    checkpointId: z.string().uuid(),
    checkpointOrdinal: z.union([z.literal(3), z.literal(6), z.literal(9)]).nullable(),
    rollingSummaryRef: z.string().uuid().nullable(),
    rollingSummaryDigest: Digest.nullable(),
    publicQueryApprovalCommandId: z.string().uuid().nullable(),
    rounds: z
      .array(
        z
          .object({
            ordinal: z.literal(1),
            publicQuestion: PublicQuestion,
            maxResults: z.literal(5),
            queryDigest: Digest,
            prerequisiteRoundRef: z.null(),
            reformulationReason: z.null(),
          })
          .strict(),
      )
      .length(1),
    requiredSourceKindIds: z.tuple([z.literal('WEB')]),
    excludedSensitiveTerms: z.array(z.string().min(1)).max(20),
    freshnessRequirement: z.literal('CURRENT_PUBLIC_EVIDENCE'),
    maxFetches: z.literal(5),
    maxProviderSendIntents: z.literal(2),
    planVersion: z.literal(1),
    deleteGeneration: z.number().int().nonnegative(),
    retentionClass: z.literal('LOCAL_PROTECTED_QUERY'),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const ExternalEvidenceQueryPlanSchema = ExternalEvidenceQueryPlanPayloadSchema.extend({ canonicalDigest: Digest }).superRefine((plan, context) => {
  const automatic = plan.checkpointOrdinal !== null;
  if (automatic !== (plan.rollingSummaryRef !== null && plan.rollingSummaryDigest !== null))
    context.addIssue({ code: 'custom', path: ['rollingSummaryRef'], message: 'automatic plans require a matching summary' });
  if (automatic !== (plan.publicQueryApprovalCommandId !== null))
    context.addIssue({ code: 'custom', path: ['publicQueryApprovalCommandId'], message: 'automatic plans require exact user query approval' });
});
export type ExternalEvidenceQueryPlan = z.infer<typeof ExternalEvidenceQueryPlanSchema>;

/** Only an explicit, separately marked public question may enter this initial plan. */
export function validatePublicEvidenceQuestion(value: string): string {
  const question = PublicQuestion.parse(value);
  const sensitive = [
    /[\r\n]|\/Users\/|\/home\/|[A-Za-z]:\\|\.\.?\/|~\//iu,
    /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/iu,
    /\b[0-9a-f]{8}-[0-9a-f-]{27,}\b|\b[0-9a-f]{32,}\b/iu,
    /\b(?:session|token|api[_ -]?key|password)\b|内网|内部代号|私有路径/iu,
  ];
  if (sensitive.some((pattern) => pattern.test(question))) throw new Error('QUERY_REDACTION_REQUIRED');
  return question;
}
