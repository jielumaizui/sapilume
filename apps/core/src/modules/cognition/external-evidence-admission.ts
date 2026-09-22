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
    status: z.literal('DENIED'),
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
        'SEARCH_GRANT_DENIED',
        'FETCH_GRANT_DENIED',
        'GAP_NOT_OPEN',
        'CAUSAL_DEPTH_LIMIT',
        'PROVIDER_ALLOWANCE_UNVERIFIED',
        'PRODUCT_BUDGET_UNAVAILABLE',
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
        providerCreditsRemaining: z.null(),
        productRequestsRemaining: z.null(),
        productCreditsRemaining: z.null(),
        nextTrustedResetAtMs: z.null(),
        maximumKnownCostUsd: z.null(),
        validUntilMs: z.number().int().nonnegative(),
        digest: Digest,
      })
      .strict(),
  })
  .strict();
export type ExternalEvidenceAdmissionEstimate = z.infer<typeof ExternalEvidenceAdmissionEstimateSchema>;
