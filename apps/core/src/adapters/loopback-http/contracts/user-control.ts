import { z } from 'zod';
import { ProcessingLocationSchema } from '../../../modules/data-lifecycle/data-lifecycle-contract.js';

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

export const ConfigurationCatalogResponseSchema = z
  .object({ entries: z.array(ConfigurationEntryViewSchema) })
  .strict();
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

export const ConfigurationResetCommandSchema = z
  .object({ key: z.string().min(1), expectedRevision: z.number().int().nonnegative() })
  .strict();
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
    reasonCode: z.enum([
      'APPLIED',
      'VALUE_INVALID',
      'REVISION_CONFLICT',
      'HISTORICAL_REJECTED_REASON_UNAVAILABLE',
    ]),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ConfigurationRevisionView = z.infer<typeof ConfigurationRevisionViewSchema>;

export const ConfigurationHistoryResponseSchema = z
  .object({ revisions: z.array(ConfigurationRevisionViewSchema) })
  .strict();
export type ConfigurationHistoryResponse = z.infer<typeof ConfigurationHistoryResponseSchema>;

/** LLM profile as the Settings model card renders it; the secret never appears. */
export const LlmModelProfileViewSchema = z
  .object({
    profileId: z.string().min(1),
    adapterKind: z.literal('OPENAI_COMPATIBLE'),
    endpointUrl: z.string().min(1),
    modelId: z.string().min(1),
    processingLocation: ProcessingLocationSchema,
    credentialSet: z.boolean(),
    credentialFingerprint: z.string().min(1).nullable(),
    inputBudgetTokens: z.number().int().min(1),
    outputBudgetTokens: z.number().int().min(1),
    state: z.enum(['candidate', 'verified', 'active']),
    generation: z.number().int().min(1),
    verifiedAtMs: z.number().int().nonnegative().nullable(),
    /** REMOTE active only: whether an exact model-processing grant matches (null otherwise). */
    remoteProcessingGranted: z.boolean().nullable(),
    /** LOCAL active only: whether an exact model-processing grant matches (null otherwise). */
    localProcessingGranted: z.boolean().nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type LlmModelProfileView = z.infer<typeof LlmModelProfileViewSchema>;

export const LlmModelProfileResponseSchema = z
  .object({ profile: LlmModelProfileViewSchema.nullable() })
  .strict();
export type LlmModelProfileResponse = z.infer<typeof LlmModelProfileResponseSchema>;

export const LlmModelProfilePutCommandSchema = z
  .object({
    profileId: z.string().min(1).optional(),
    endpointUrl: z.string().min(1).max(2048),
    modelId: z.string().min(1).max(256),
    credential: z.discriminatedUnion('action', [
      z.object({ action: z.literal('keep') }).strict(),
      z.object({ action: z.literal('set'), secret: z.string().min(1).max(1024) }).strict(),
      z.object({ action: z.literal('clear') }).strict(),
    ]),
    inputBudgetTokens: z.number().int().min(1).max(1_000_000),
    outputBudgetTokens: z.number().int().min(1).max(1_000_000),
  })
  .strict();
export type LlmModelProfilePutCommand = z.infer<typeof LlmModelProfilePutCommandSchema>;

/** Synthetic smoke: only built-in synthetic text ever leaves the process. */
export const LlmModelProfileSmokeCommandSchema = z
  .object({
    profileId: z.string().min(1),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();
export type LlmModelProfileSmokeCommand = z.infer<typeof LlmModelProfileSmokeCommandSchema>;

/** Activation CAS: checks generation, same-generation receipt and capability; never grants. */
export const LlmModelProfileActivateCommandSchema = z
  .object({
    profileId: z.string().min(1),
    expectedGeneration: z.number().int().min(1),
  })
  .strict();
export type LlmModelProfileActivateCommand = z.infer<typeof LlmModelProfileActivateCommandSchema>;
