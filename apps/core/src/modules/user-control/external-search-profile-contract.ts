import { z } from 'zod';

export const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
export const TAVILY_SEARCH_DESTINATION_FINGERPRINT = 'sha256:cd7e765e5d792cc49ea23bd65054a5060d32a93ccbb5593260f30399bfc833ce';
const QuotaPoolRefSchema = z.string().regex(/^(?:default|pool-[23])$/u);

const CredentialSlotSchema = z
  .object({
    ordinal: z.number().int().min(1).max(3),
    credentialRef: z.string().min(1),
    quotaPoolRef: QuotaPoolRefSchema,
    status: z.enum(['READY', 'NEEDS_REBIND']),
  })
  .strict();

export const ConfirmedCreditAllowanceSchema = z
  .object({
    observedAtMs: z.number().int().nonnegative(),
    contractDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    pools: z
      .array(
        z
          .object({
            quotaPoolRef: QuotaPoolRefSchema,
            remainingCredits: z.number().int().nonnegative(),
            resetAtMs: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(3)
      .superRefine((pools, context) => {
        if (new Set(pools.map((pool) => pool.quotaPoolRef)).size !== pools.length) context.addIssue({ code: 'custom', message: 'quota pools must be unique' });
      }),
  })
  .strict();

export const ExternalSearchProfileSchema = z
  .object({
    profileId: z.string().uuid(),
    generation: z.number().int().positive(),
    restoreEpoch: z.number().int().nonnegative(),
    enabled: z.boolean(),
    providerAdapterId: z.literal('TAVILY_SEARCH_V1'),
    destinationFingerprint: z.literal(TAVILY_SEARCH_DESTINATION_FINGERPRINT),
    searchDepth: z.literal('BASIC'),
    topic: z.literal('GENERAL'),
    fetchEgressClass: z.enum(['PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST']),
    resultHostAllowlist: z.array(z.string().min(1).max(253)).max(10),
    redirectPolicy: z.literal('SAME_ORIGIN_ONLY'),
    credentialSlots: z.array(CredentialSlotSchema).min(1).max(3),
    confirmedCreditAllowance: ConfirmedCreditAllowanceSchema.nullable(),
    automaticSearchDailyLimit: z.literal(20),
    automaticSearchMonthlyCreditLimit: z.literal(600),
    totalSearchDailyLimit: z.literal(25),
    totalSearchMonthlyCreditLimit: z.literal(800),
    monthlyReserveCreditFloor: z.literal(200),
    maxProviderSendIntents: z.literal(2),
    maxSemanticRounds: z.literal(2),
    maxResultsPerRound: z.literal(5),
    maxFetches: z.literal(5),
    fetchRequestDailyLimit: z.literal(25),
    byteDailyLimit: z.literal(50 * 1024 * 1024),
    knownCostDailyLimitUsd: z.literal(0),
    allowUnknownCost: z.literal(false),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((profile, context) => {
    if (profile.credentialSlots.some((slot, index) => slot.ordinal !== index + 1))
      context.addIssue({ code: 'custom', path: ['credentialSlots'], message: 'credential slots must be ordered without gaps' });
    if (profile.fetchEgressClass === 'HOST_ALLOWLIST' && profile.resultHostAllowlist.length === 0)
      context.addIssue({ code: 'custom', path: ['resultHostAllowlist'], message: 'host allowlist cannot be empty' });
    if (profile.fetchEgressClass !== 'HOST_ALLOWLIST' && profile.resultHostAllowlist.length !== 0)
      context.addIssue({ code: 'custom', path: ['resultHostAllowlist'], message: 'public HTTPS policy has no host allowlist' });
    const allowancePools = new Set(profile.confirmedCreditAllowance?.pools.map((pool) => pool.quotaPoolRef) ?? []);
    const slotPools = new Set(profile.credentialSlots.map((slot) => slot.quotaPoolRef));
    if (profile.confirmedCreditAllowance !== null && (allowancePools.size !== slotPools.size || [...slotPools].some((pool) => !allowancePools.has(pool))))
      context.addIssue({ code: 'custom', path: ['confirmedCreditAllowance'], message: 'confirmed quota pools must match credential slots' });
  });
export type ExternalSearchProfile = z.infer<typeof ExternalSearchProfileSchema>;

export const SaveExternalSearchProfileSchema = z
  .object({
    expectedGeneration: z.number().int().nonnegative(),
    enabled: z.boolean(),
    fetchEgressClass: z.enum(['PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST']),
    resultHostAllowlist: z.array(z.string().trim().min(1).max(253)).max(10),
    credentialSlots: z
      .array(
        z
          .object({
            ordinal: z.number().int().min(1).max(3),
            quotaPoolRef: QuotaPoolRefSchema.default('default'),
            credential: z.discriminatedUnion('action', [
              z.object({ action: z.literal('keep') }).strict(),
              z.object({ action: z.literal('set'), secret: z.string().min(16).max(512) }).strict(),
            ]),
          })
          .strict(),
      )
      .min(1)
      .max(3),
  })
  .strict();
export type SaveExternalSearchProfile = z.infer<typeof SaveExternalSearchProfileSchema>;
