import { z } from 'zod';
import {
  ModelDestinationPolicySchema,
  ModelAdapterKindSchema,
  LlmStructuredOutputModeSchema,
  ModelProfileLimitsSchema,
  ModelRoleSchema,
  RERANKER_CANDIDATE_LIMIT_MAX,
} from '../../../modules/user-control/user-control-contract.js';

export {
  F1_CONFIGURATION_KEYS,
  type F1ConfigurationKey,
} from '../../../application/configuration-keys.js';

export const ConfigurationEntryViewSchema = z
  .object({
    key: z.string().min(1),
    owner: z.string().min(1),
    valueType: z.literal('integer'),
    unit: z.string().min(1),
    scope: z.literal('USER_GLOBAL'),
    visibility: z.literal('STANDARD'),
    applyMode: z.enum(['HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED']),
    sensitivity: z.literal('PUBLIC_CONFIG'),
    /** AUTO keys resolve their effective number from the live formula. */
    defaultMode: z.enum(['FIXED', 'AUTO']),
    /** The fixed default or AUTO constant; null while AUTO is model-computed. */
    defaultValue: z.number().int().nullable(),
    hardMinimum: z.number().int(),
    hardMaximum: z.number().int(),
    savedValue: z.number().int().nullable(),
    /** Null only while an AUTO value needs a model that is not active yet. */
    effectiveValue: z.number().int().nullable(),
    revision: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type ConfigurationEntryView = z.infer<typeof ConfigurationEntryViewSchema>;

export const ConfigurationCatalogResponseSchema = z.object({ entries: z.array(ConfigurationEntryViewSchema) }).strict();
export type ConfigurationCatalogResponse = z.infer<typeof ConfigurationCatalogResponseSchema>;

export const ConfigurationChangesCommandSchema = z
  .object({
    changes: z
      .array(
        z
          .object({
            key: z.string().min(1),
            value: z.number().int(),
            expectedRevision: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();
export type ConfigurationChangesCommand = z.infer<typeof ConfigurationChangesCommandSchema>;

export const ConfigurationResetCommandSchema = z.object({ key: z.string().min(1), expectedRevision: z.number().int().nonnegative() }).strict();
export type ConfigurationResetCommand = z.infer<typeof ConfigurationResetCommandSchema>;

export const ConfigurationRevisionViewSchema = z
  .object({
    revisionId: z.string().min(1),
    key: z.string().min(1),
    value: z.number().int().nullable(),
    previousValue: z.number().int().nullable(),
    expectedRevision: z.number().int().nonnegative(),
    appliedRevision: z.number().int().nonnegative(),
    applyMode: z.enum(['HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED']),
    result: z.enum(['applied', 'rejected']),
    reasonCode: z.enum(['APPLIED', 'VALUE_INVALID', 'REVISION_CONFLICT', 'HISTORICAL_REJECTED_REASON_UNAVAILABLE']),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ConfigurationRevisionView = z.infer<typeof ConfigurationRevisionViewSchema>;

export const ConfigurationHistoryResponseSchema = z
  .object({
    revisions: z.array(ConfigurationRevisionViewSchema).max(100),
    nextCursor: z.string().min(1).max(4_096).nullable(),
  })
  .strict();
export type ConfigurationHistoryResponse = z.infer<typeof ConfigurationHistoryResponseSchema>;

/** A role's model profile as the Settings card renders it; the secret never appears. */
export const ModelProfileViewSchema = z
  .object({
    profileId: z.string().min(1),
    role: ModelRoleSchema,
    adapterKind: ModelAdapterKindSchema,
    endpointUrl: z.string().min(1),
    modelId: z.string().min(1),
    destination: ModelDestinationPolicySchema,
    destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    credentialSet: z.boolean(),
    credentialFingerprint: z.string().min(1).nullable(),
    limits: ModelProfileLimitsSchema,
    capabilityFingerprint: z.string().min(1).nullable(),
    state: z.enum(['candidate', 'verified', 'active']),
    generation: z.number().int().min(1),
    verifiedAtMs: z.number().int().nonnegative().nullable(),
    /** Exact remote model-processing purposes for this verified or active profile. */
    remoteProcessingGrants: z
      .array(
        z.enum([
          'COGNITION_INTERPRETATION',
          'COGNITION_CONSOLIDATION',
          'JUDGMENT_STANDARD_EXTRACTION',
          'JUDGMENT_REVIEW',
          'EXTERNAL_EVIDENCE_RELEVANCE',
          'EMBEDDING_INDEX',
          'EMBEDDING_QUERY',
          'RERANK',
          'EVIDENCE_ANSWER',
          'EVOLUTION_PROPOSAL',
          'EVOLUTION_EVALUATION',
          'PROBLEM_ANALYSIS',
          'CAPABILITY_BUILD',
        ]),
      )
      .max(10)
      .nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ModelProfileView = z.infer<typeof ModelProfileViewSchema>;

export const ModelProfileResponseSchema = z.object({ profile: ModelProfileViewSchema.nullable() }).strict();
export type ModelProfileResponse = z.infer<typeof ModelProfileResponseSchema>;

export const ModelRoleProfilesViewSchema = z
  .object({
    active: ModelProfileViewSchema.nullable(),
    backups: z.array(ModelProfileViewSchema).max(2),
  })
  .strict();
export type ModelRoleProfilesView = z.infer<typeof ModelRoleProfilesViewSchema>;
export const ModelRoleProfilesResponseSchema = z.object({ profiles: ModelRoleProfilesViewSchema }).strict();

/** All three roles expose active and unactivated profiles explicitly. */
export const ModelProfilesOverviewResponseSchema = z
  .object({
    profiles: z
      .object({
        llm: ModelRoleProfilesViewSchema,
        embedding: ModelRoleProfilesViewSchema,
        reranker: ModelRoleProfilesViewSchema,
      })
      .strict(),
  })
  .strict();
export type ModelProfilesOverviewResponse = z.infer<typeof ModelProfilesOverviewResponseSchema>;

const ModelProfileCredentialCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('keep') }).strict(),
  z.object({ action: z.literal('set'), secret: z.string().min(1).max(1024) }).strict(),
  z.object({ action: z.literal('clear') }).strict(),
]);

const ModelProfileCommandBaseSchema = z.object({
  profileId: z.string().min(1).optional(),
  expectedGeneration: z.number().int().min(1).optional(),
  endpointUrl: z.string().min(1).max(2048),
  modelId: z.string().min(1).max(256),
  credential: ModelProfileCredentialCommandSchema,
});

function requireProfileCasPair(
  command: {
    readonly profileId?: string | undefined;
    readonly expectedGeneration?: number | undefined;
  },
  context: z.core.$RefinementCtx,
): void {
  if ((command.profileId === undefined) !== (command.expectedGeneration === undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'profileId and expectedGeneration must be supplied together',
      input: command,
    });
  }
}

export const ModelProfilePutCommandSchema = ModelProfileCommandBaseSchema.extend({
  adapterKind: ModelAdapterKindSchema.optional(),
  structuredOutput: LlmStructuredOutputModeSchema.optional(),
  inputBudgetTokens: z.number().int().min(1).max(1_000_000),
  outputBudgetTokens: z.number().int().min(1).max(1_000_000),
  timeoutMs: z.number().int().min(1_000).max(120_000),
})
  .strict()
  .superRefine(requireProfileCasPair);
export type ModelProfilePutCommand = z.infer<typeof ModelProfilePutCommandSchema>;

export const EmbeddingModelProfilePutCommandSchema = ModelProfileCommandBaseSchema.extend({
  dimension: z.number().int().min(1).max(16_384),
  timeoutMs: z.number().int().min(1_000).max(120_000),
})
  .strict()
  .superRefine(requireProfileCasPair);
export type EmbeddingModelProfilePutCommand = z.infer<typeof EmbeddingModelProfilePutCommandSchema>;

export const RerankerModelProfilePutCommandSchema = ModelProfileCommandBaseSchema.extend({
  candidateLimit: z.number().int().min(1).max(RERANKER_CANDIDATE_LIMIT_MAX),
  timeoutMs: z.number().int().min(1_000).max(120_000),
})
  .strict()
  .superRefine(requireProfileCasPair);
export type RerankerModelProfilePutCommand = z.infer<typeof RerankerModelProfilePutCommandSchema>;

/** Synthetic smoke: only built-in synthetic text ever leaves the process. */
export const ModelProfileSmokeCommandSchema = z
  .object({
    profileId: z.string().min(1),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();
export type ModelProfileSmokeCommand = z.infer<typeof ModelProfileSmokeCommandSchema>;

/** Activation CAS: checks generation, same-generation receipt and capability; never grants. */
export const ModelProfileActivateCommandSchema = z
  .object({
    profileId: z.string().min(1),
    expectedGeneration: z.number().int().min(1),
  })
  .strict();
export type ModelProfileActivateCommand = z.infer<typeof ModelProfileActivateCommandSchema>;

const VectorGenerationSchema = z
  .object({
    generationId: z.string().min(1),
    profileId: z.string().min(1),
    profileGeneration: z.number().int().min(1),
    dimension: z.number().int().min(1).max(16_384),
    expectedItemCount: z.number().int().nonnegative(),
    status: z.enum(['BUILDING', 'ACTIVE', 'FAILED', 'RETIRED']),
    lastErrorCode: z.string().nullable(),
    createdAtMs: z.number().int().nonnegative(),
    activatedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const VectorIndexStatusResponseSchema = z
  .object({
    readiness: z.enum(['UNAVAILABLE', 'BUILDING', 'CURRENT', 'STALE']),
    active: VectorGenerationSchema.nullable(),
    building: VectorGenerationSchema.nullable(),
    failed: VectorGenerationSchema.nullable(),
  })
  .strict();
export type VectorIndexStatusResponse = z.infer<typeof VectorIndexStatusResponseSchema>;
