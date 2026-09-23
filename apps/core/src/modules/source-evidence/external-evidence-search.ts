import { z } from 'zod';

const Digest = z.string().regex(/^[a-f0-9]{64}$/u);

export const StartExternalEvidenceSearchSchema = z
  .object({
    gapId: z.string().uuid(),
    gapGeneration: z.number().int().positive(),
    planId: z.string().uuid(),
    planDigest: Digest,
  })
  .strict();
export type StartExternalEvidenceSearch = z.infer<typeof StartExternalEvidenceSearchSchema>;

export const ExternalEvidenceSearchOperationStateSchema = z.enum([
  'QUEUED',
  'SEARCHING',
  'FETCHING',
  'RECONCILING',
  'COMPLETED',
  'PARTIAL',
  'FAILED',
  'CANCELLED',
  'INVALIDATED',
]);
export type ExternalEvidenceSearchOperationState = z.infer<typeof ExternalEvidenceSearchOperationStateSchema>;

export const ExternalEvidenceAttemptStateSchema = z.enum([
  'RESERVED',
  'SEND_INTENT_DURABLE',
  'SENT',
  'SUCCEEDED',
  'FAILED_RETRYABLE',
  'FAILED_TERMINAL',
  'SENT_UNKNOWN',
  'CANCELLED_BEFORE_SEND',
]);
export type ExternalEvidenceAttemptState = z.infer<typeof ExternalEvidenceAttemptStateSchema>;

export const ExternalEvidenceSearchOperationSchema = z
  .object({
    operationId: z.string().uuid(),
    triggerKind: z.enum(['USER_REQUEST', 'AUTOMATIC_CHECKPOINT']),
    status: ExternalEvidenceSearchOperationStateSchema,
    gapId: z.string().min(1),
    gapGeneration: z.number().int().positive(),
    judgmentRevisionId: z.string().min(1),
    checkpointId: z.string().min(1),
    initialPlanId: z.string().min(1),
    initialPlanDigest: Digest,
    currentPlanId: z.string().min(1),
    currentPlanDigest: Digest,
    currentPlanGeneration: z.number().int().min(1).max(2),
    roundCursor: z.number().int().min(1).max(2),
    causalRootRef: z.string().min(1).max(512),
    autoSearchDepth: z.number().int().min(0).max(1),
    profileId: z.string().uuid(),
    profileGeneration: z.number().int().positive(),
    destinationFingerprint: z.string().min(1),
    credentialSlotOrdinal: z.number().int().min(1).max(3),
    quotaPoolRef: z.string().min(1).max(64),
    authorizationId: z.string().uuid(),
    authorizationGeneration: z.number().int().positive(),
    searchPermissionId: z.string().min(1),
    fetchPermissionId: z.string().min(1),
    dataPermissionGeneration: z.number().int().nonnegative(),
    deletionGeneration: z.number().int().nonnegative(),
    restoreEpoch: z.number().int().nonnegative(),
    sendIntentCount: z.number().int().min(0).max(2),
    metadataResultCount: z.number().int().min(0).max(10),
    fetchCount: z.number().int().min(0).max(5),
    readableSourceCount: z.number().int().min(0).max(5),
    resultSetDigest: Digest.nullable(),
    terminalReason: z.string().nullable(),
    waitReason: z.enum(['PROVIDER_RATE_LIMITED', 'ALL_QUOTA_POOLS_EXHAUSTED', 'PRODUCT_BUDGET_EXHAUSTED']).nullable(),
    generation: z.number().int().positive(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ExternalEvidenceSearchOperation = z.infer<typeof ExternalEvidenceSearchOperationSchema>;

export const ExternalEvidenceSearchAttemptSchema = z
  .object({
    attemptId: z.string().uuid(),
    operationId: z.string().uuid(),
    attemptKind: z.enum(['SEARCH', 'FETCH']),
    roundOrdinal: z.number().int().min(1).max(2),
    resultId: z.string().uuid().nullable(),
    requestIdentity: z.string().uuid(),
    state: ExternalEvidenceAttemptStateSchema,
    requestDigest: Digest,
    destination: z.record(z.string(), z.unknown()),
    inputSnapshot: z.record(z.string(), z.unknown()).nullable(),
    acceptedInputCut: z.record(z.string(), z.unknown()).nullable(),
    credentialSlotOrdinal: z.number().int().min(1).max(3).nullable(),
    quotaPoolRef: z.string().min(1).max(64).nullable(),
    reservedCredits: z.number().int().min(0).max(1),
    reservedBytes: z.number().int().nonnegative(),
    actualCredits: z.number().int().min(0).max(1).nullable(),
    actualBytes: z.number().int().nonnegative().nullable(),
    knownCostMicrousd: z.number().int().nonnegative().nullable(),
    responseStatus: z.number().int().min(100).max(599).nullable(),
    responseDigest: Digest.nullable(),
    errorCode: z.string().nullable(),
    createdAtMs: z.number().int().nonnegative(),
    intentAtMs: z.number().int().nonnegative().nullable(),
    sentAtMs: z.number().int().nonnegative().nullable(),
    settledAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type ExternalEvidenceSearchAttempt = z.infer<typeof ExternalEvidenceSearchAttemptSchema>;

export const ExternalEvidenceSearchResultSchema = z
  .object({
    resultId: z.string().uuid(),
    operationId: z.string().uuid(),
    roundOrdinal: z.number().int().min(1).max(2),
    resultOrdinal: z.number().int().min(1).max(5),
    title: z.string().max(2_048),
    canonicalUrl: z.string().max(4_096),
    publishedAtMs: z.number().int().nonnegative().nullable(),
    providerScore: z.number().finite().nullable(),
    metadataDigest: Digest,
    provenanceGroupKey: Digest,
    fetchState: z.enum(['NOT_ATTEMPTED', 'FETCHED', 'REJECTED', 'FAILED']),
    rejectionReason: z.string().nullable(),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ExternalEvidenceSearchResult = z.infer<typeof ExternalEvidenceSearchResultSchema>;

export interface ExternalEvidenceSearchClaim {
  readonly operationId: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
}

export interface ExternalEvidenceBudgetLimits {
  readonly automaticDailyRequests: 20;
  readonly automaticMonthlyCredits: 600;
  readonly totalDailyRequests: 25;
  readonly totalMonthlyCredits: 800;
  readonly monthlyReserveCredits: 200;
  readonly fetchDailyRequests: 25;
  readonly fetchDailyBytes: number;
  readonly knownCostDailyMicrousd: number;
}
