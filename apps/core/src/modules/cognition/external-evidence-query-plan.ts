import { z } from 'zod';
import { ExternalEvidenceQueryAcceptanceSchema, publicEvidenceQueryQuestion } from './public-evidence-query.js';

const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
const PublicQuestion = z.string().trim().min(8).max(240);

export const ExternalEvidenceReformulationReasonSchema = z.enum([
  'ZERO_QUALIFYING_READABLE_SOURCE',
  'SINGLE_PROVENANCE_GROUP',
  'ALL_SOURCES_STALE',
  'REQUIREMENT_NOT_COVERED',
  'CONFLICT_UNRESOLVED',
  'METADATA_ONLY_OR_UNREADABLE',
  'QUERY_SCOPE_CORRECTED',
]);
export type ExternalEvidenceReformulationReason = z.infer<typeof ExternalEvidenceReformulationReasonSchema>;

const RoundOneSchema = z
  .object({
    ordinal: z.literal(1),
    publicQuestion: PublicQuestion,
    maxResults: z.literal(5),
    queryDigest: Digest,
    prerequisiteRoundRef: z.null(),
    reformulationReason: z.null(),
  })
  .strict();

const RoundTwoSchema = z
  .object({
    ordinal: z.literal(2),
    publicQuestion: PublicQuestion,
    maxResults: z.literal(5),
    queryDigest: Digest,
    prerequisiteRoundRef: Digest,
    reformulationReason: ExternalEvidenceReformulationReasonSchema,
  })
  .strict();

const CommonPlanShape = {
  gapId: z.string().uuid(),
  gapGeneration: z.number().int().positive(),
  causalRootRef: z.string().min(1).max(512),
  autoSearchDepth: z.literal(0),
  checkpointId: z.string().uuid(),
  checkpointOrdinal: z.union([z.literal(3), z.literal(6), z.literal(9)]).nullable(),
  rollingSummaryRef: z.string().uuid().nullable(),
  rollingSummaryDigest: Digest.nullable(),
  publicQueryApprovalCommandId: z.string().uuid().nullable(),
  requiredSourceKindIds: z.tuple([z.literal('WEB')]),
  excludedSensitiveTerms: z.array(z.string().min(1)).max(20),
  freshnessRequirement: z.literal('CURRENT_PUBLIC_EVIDENCE'),
  maxFetches: z.literal(5),
  maxProviderSendIntents: z.literal(2),
  planVersion: z.union([z.literal(1), z.literal(2)]),
  acceptance: ExternalEvidenceQueryAcceptanceSchema.optional(),
  deleteGeneration: z.number().int().nonnegative(),
  retentionClass: z.literal('LOCAL_PROTECTED_QUERY'),
  createdAtMs: z.number().int().nonnegative(),
} as const;

const InitialPlanPayloadSchema = z
  .object({
    planId: z.string().uuid(),
    planGeneration: z.literal(1),
    parentPlanRef: z.null(),
    ...CommonPlanShape,
    rounds: z.tuple([RoundOneSchema]),
  })
  .strict();

const SuccessorPlanPayloadSchema = z
  .object({
    planId: z.string().uuid(),
    planGeneration: z.literal(2),
    parentPlanRef: z.string().uuid(),
    ...CommonPlanShape,
    rounds: z.tuple([RoundOneSchema, RoundTwoSchema]),
  })
  .strict();

export const ExternalEvidenceQueryPlanPayloadSchema = z.discriminatedUnion('planGeneration', [InitialPlanPayloadSchema, SuccessorPlanPayloadSchema]);

export const ExternalEvidenceQueryPlanSchema = z
  .discriminatedUnion('planGeneration', [
    InitialPlanPayloadSchema.extend({ canonicalDigest: Digest }),
    SuccessorPlanPayloadSchema.extend({ canonicalDigest: Digest }),
  ])
  .superRefine((plan, context) => {
    if ((plan.planVersion === 2) !== (plan.acceptance !== undefined))
      context.addIssue({ code: 'custom', path: ['acceptance'], message: 'current plans require an explicit acceptance mode' });
    const automatic = plan.checkpointOrdinal !== null;
    if (automatic !== (plan.rollingSummaryRef !== null && plan.rollingSummaryDigest !== null))
      context.addIssue({ code: 'custom', path: ['rollingSummaryRef'], message: 'automatic plans require a matching summary' });
    if ((automatic && plan.acceptance?.mode !== 'PUBLIC_ENVELOPE') !== (plan.publicQueryApprovalCommandId !== null))
      context.addIssue({ code: 'custom', path: ['publicQueryApprovalCommandId'], message: 'automatic plans require exact user query approval' });
    if (plan.acceptance?.mode === 'PUBLIC_ENVELOPE') {
      const acceptance = plan.acceptance;
      if (!automatic || plan.rounds.some((round) => round.publicQuestion !== publicEvidenceQueryQuestion(acceptance, round.ordinal)))
        context.addIssue({ code: 'custom', path: ['rounds'], message: 'public-envelope queries must use their exact public terms' });
    }
    if (plan.planGeneration === 2 && plan.rounds[0].queryDigest === plan.rounds[1].queryDigest)
      context.addIssue({ code: 'custom', path: ['rounds', 1, 'queryDigest'], message: 'Round 2 must use a distinct query digest' });
  });
export type ExternalEvidenceQueryPlan = z.infer<typeof ExternalEvidenceQueryPlanSchema>;

/** Only an explicit, separately marked public question may enter a plan. */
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
