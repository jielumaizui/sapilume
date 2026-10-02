import { z } from 'zod';

export const PublicEvidenceSpanRefSchema = z
  .object({
    sourceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    quoteSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export type PublicEvidenceSpanRef = z.infer<typeof PublicEvidenceSpanRefSchema>;

export const PublicSearchInputPolicySchema = z
  .object({
    allowAdmittedWeb: z.boolean(),
    declaredPublicSpans: z.array(PublicEvidenceSpanRefSchema).max(128),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.declaredPublicSpans.map((span) => span.evidenceSpanId)).size !== value.declaredPublicSpans.length)
      context.addIssue({ code: 'custom', path: ['declaredPublicSpans'], message: 'public spans must be unique' });
  });

export const ExternalSearchScopeSchema = z
  .object({
    allowedGapTargetKinds: z
      .array(z.enum(['STANDARD_REQUIREMENT', 'REVIEW_FINDING_ITEM', 'USER_REQUEST']))
      .min(1)
      .max(3),
    queryPayloadClass: z.literal('PUBLIC_ABSTRACTED_GAP_V1'),
    allowRawUserTerms: z.literal(false),
    publicInputPolicy: PublicSearchInputPolicySchema.optional(),
    providerApiDestinationFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    resultFetchEgressClass: z.enum(['PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST']),
    hostAllowlist: z.array(z.string().min(1).max(253)).max(10),
    allowedMediaTypes: z
      .array(z.enum(['text/html', 'text/plain', 'application/pdf']))
      .min(1)
      .max(3),
    maxRepresentationBytes: z
      .number()
      .int()
      .min(1)
      .max(2 * 1024 * 1024),
    retentionPolicy: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('METADATA_ONLY') }).strict(),
      z.object({ kind: z.literal('EXCERPT'), maxDurationDays: z.number().int().min(1).max(365) }).strict(),
    ]),
    validUntilMs: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.allowedGapTargetKinds).size !== value.allowedGapTargetKinds.length)
      context.addIssue({ code: 'custom', path: ['allowedGapTargetKinds'], message: 'gap kinds must be unique' });
    if (value.resultFetchEgressClass === 'HOST_ALLOWLIST' && value.hostAllowlist.length === 0)
      context.addIssue({ code: 'custom', path: ['hostAllowlist'], message: 'host allowlist cannot be empty' });
    if (value.resultFetchEgressClass !== 'HOST_ALLOWLIST' && value.hostAllowlist.length !== 0)
      context.addIssue({ code: 'custom', path: ['hostAllowlist'], message: 'public HTTPS policy does not carry a host allowlist' });
  });
export type ExternalSearchScope = z.infer<typeof ExternalSearchScopeSchema>;

export const ExternalSearchAuthorizationSchema = z
  .object({
    authorizationId: z.string().uuid(),
    userId: z.string().min(1),
    generation: z.number().int().min(1),
    state: z.enum(['ACTIVE', 'REVOKED']),
    scope: ExternalSearchScopeSchema,
    scopeDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    searchPermissionId: z.string().uuid(),
    fetchPermissionId: z.string().uuid(),
    approvalEvidenceSpanId: z.string().min(1),
    approvalCommandId: z.string().min(1).max(256),
    profileId: z.string().uuid(),
    profileGeneration: z.number().int().min(1),
    dataPermissionGeneration: z.number().int().nonnegative(),
    deletionGeneration: z.number().int().nonnegative(),
    restoreEpoch: z.number().int().nonnegative(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    revokedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type ExternalSearchAuthorization = z.infer<typeof ExternalSearchAuthorizationSchema>;

export const ApproveExternalSearchAuthorizationSchema = z
  .object({
    commandId: z.string().min(1).max(256),
    approvalText: z
      .string()
      .min(1)
      .max(4_000)
      .refine((text) => text.trim().length > 0),
    scope: ExternalSearchScopeSchema,
    expectedAuthorizationGeneration: z.number().int().nonnegative(),
    expectedP5Revision: z.number().int().nonnegative(),
    expectedAutomaticSearchRevision: z.number().int().nonnegative(),
    expectedProfileGeneration: z.number().int().positive(),
    expectedDataPermissionGeneration: z.number().int().nonnegative(),
    expectedDeletionGeneration: z.number().int().nonnegative(),
    expectedRestoreEpoch: z.number().int().nonnegative(),
  })
  .strict();
export type ApproveExternalSearchAuthorization = z.infer<typeof ApproveExternalSearchAuthorizationSchema>;

export const RevokeExternalSearchAuthorizationSchema = z.object({ expectedGeneration: z.number().int().positive() }).strict();

export const ExternalSearchAuthorizationPreconditionsSchema = z
  .object({
    authorizationGeneration: z.number().int().nonnegative(),
    p5Revision: z.number().int().nonnegative(),
    automaticSearchRevision: z.number().int().nonnegative(),
    profileGeneration: z.number().int().positive().nullable(),
    profileReady: z.boolean(),
    dataPermissionGeneration: z.number().int().nonnegative(),
    deletionGeneration: z.number().int().nonnegative(),
    restoreEpoch: z.number().int().nonnegative(),
  })
  .strict();
export type ExternalSearchAuthorizationPreconditions = z.infer<typeof ExternalSearchAuthorizationPreconditionsSchema>;
