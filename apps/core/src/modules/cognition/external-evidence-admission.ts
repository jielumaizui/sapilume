import { z } from 'zod';

const Digest = z.string().regex(/^[a-f0-9]{64}$/u);

export const ExternalEvidenceAdmissionEstimateSchema = z
  .object({
    gapId: z.string().uuid(),
    gapGeneration: z.number().int().positive(),
    planId: z.string().uuid(),
    planDigest: Digest,
    profileGeneration: z.number().int().positive().nullable(),
    authorizationGeneration: z.number().int().positive().nullable(),
    destinationFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    status: z.enum(['ADMITTED', 'DENIED']),
    denialReasons: z.array(
      z.enum([
        'P5_DISABLED',
        'AUTOMATIC_SEARCH_DISABLED',
        'PROFILE_MISSING',
        'PROFILE_DISABLED',
        'CREDENTIAL_MISSING',
        'AUTHORIZATION_MISSING',
        'AUTHORIZATION_STALE',
        'GAP_SCOPE_DENIED',
        'REQUIREMENT_NOT_PUBLIC_SEARCHABLE',
        'SEARCH_GRANT_DENIED',
        'FETCH_GRANT_DENIED',
        'MODEL_PROFILE_MISSING',
        'MODEL_RELEVANCE_GRANT_DENIED',
        'GAP_NOT_OPEN',
        'CAUSAL_DEPTH_LIMIT',
        'CAUSAL_ROOT_SEND_LIMIT',
        'PUBLIC_QUERY_BASIS_DENIED',
        'PROVIDER_ALLOWANCE_UNVERIFIED',
        'PROVIDER_ALLOWANCE_EXHAUSTED',
        'PRODUCT_BUDGET_UNAVAILABLE',
        'SEARCH_CIRCUIT_OPEN',
      ]),
    ),
    quote: z
      .object({
        worstCaseBasicRequests: z.literal(2),
        worstCaseCredits: z.literal(2),
        maxFetches: z.literal(5),
        maxFetchBytes: z.number().int().nonnegative().nullable(),
        automaticDailyRequestLimit: z.literal(20),
        automaticMonthlyCreditLimit: z.literal(600),
        totalDailyRequestLimit: z.literal(25),
        totalMonthlyCreditLimit: z.literal(800),
        monthlyUntouchableReserve: z.literal(200),
        providerCreditsRemaining: z.number().int().nonnegative().nullable(),
        productRequestsRemaining: z.number().int().nonnegative().nullable(),
        productCreditsRemaining: z.number().int().nonnegative().nullable(),
        nextTrustedResetAtMs: z.number().int().nonnegative().nullable(),
        maximumKnownCostUsd: z.number().nonnegative().nullable(),
        validUntilMs: z.number().int().nonnegative(),
        digest: Digest,
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.status === 'ADMITTED') !== (value.denialReasons.length === 0))
      context.addIssue({ code: 'custom', path: ['denialReasons'], message: 'admitted estimates cannot carry denial reasons' });
  });
export type ExternalEvidenceAdmissionEstimate = z.infer<typeof ExternalEvidenceAdmissionEstimateSchema>;
