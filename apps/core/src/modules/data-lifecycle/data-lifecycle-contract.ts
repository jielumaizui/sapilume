import { z } from 'zod';

/** Every durable use of user-owned data. New kinds join with their first consumer. */
export const DataUseKindSchema = z.enum([
  'NEW_CONVERSATION_CAPTURE',
  'NEW_FILE_IMPORT',
  'MODEL_PROCESSING',
  'CONTEXT_DELIVERY',
]);
export type DataUseKind = z.infer<typeof DataUseKindSchema>;
export const DATA_USE_KINDS = DataUseKindSchema.options;

export const ProcessingLocationSchema = z.enum(['LOCAL', 'REMOTE']);
export type ProcessingLocation = z.infer<typeof ProcessingLocationSchema>;

export const DataUseRetentionPolicySchema = z.enum(['KEEP_UNTIL_USER_DELETES']);
export type DataUseRetentionPolicy = z.infer<typeof DataUseRetentionPolicySchema>;

/** The complete global scope a consumer asks DataLifecycle to authorize. */
export const DataUseScopeSchema = z
  .object({
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable(),
    sourceId: z.string().min(1).nullable(),
    operationId: z.string().min(1).nullable(),
    processingLocation: ProcessingLocationSchema.nullable(),
    providerId: z.string().min(1).nullable(),
    profileGeneration: z.number().int().min(1).nullable(),
  })
  .strict();
export type DataUseScope = z.infer<typeof DataUseScopeSchema>;

export const DataUseGrantStateSchema = z.enum(['granted', 'revoked']);
export type DataUseGrantState = z.infer<typeof DataUseGrantStateSchema>;

export const DataUseGrantSchema = z
  .object({
    permissionId: z.string().min(1),
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable(),
    sourceId: z.string().min(1).nullable(),
    operationId: z.string().min(1).nullable(),
    processingLocation: ProcessingLocationSchema.nullable(),
    providerId: z.string().min(1).nullable(),
    profileGeneration: z.number().int().min(1).nullable(),
    state: DataUseGrantStateSchema,
    generation: z.number().int().min(1),
    retentionPolicy: DataUseRetentionPolicySchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DataUseGrant = z.infer<typeof DataUseGrantSchema>;

/** Omitted dimensions are intentionally unrestricted and persist as null. */
export const GrantDataUseCommandSchema = z
  .object({
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable().default(null),
    sourceId: z.string().min(1).nullable().default(null),
    operationId: z.string().min(1).nullable().default(null),
    processingLocation: ProcessingLocationSchema.nullable().default(null),
    providerId: z.string().min(1).nullable().default(null),
    profileGeneration: z.number().int().min(1).nullable().default(null),
    retentionPolicy: DataUseRetentionPolicySchema.default('KEEP_UNTIL_USER_DELETES'),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.useKind === 'CONTEXT_DELIVERY' && command.agentRegistrationId === null) {
      context.addIssue({
        code: 'custom',
        path: ['agentRegistrationId'],
        message: 'context delivery requires one receiving Agent registration',
      });
    }
  });
export type GrantDataUseCommand = z.input<typeof GrantDataUseCommandSchema>;
export type ParsedGrantDataUseCommand = z.output<typeof GrantDataUseCommandSchema>;

/** One stable identity for one grant scope; generations remain separate facts. */
export function dataUseScopeTargetKey(input: ParsedGrantDataUseCommand): string {
  return JSON.stringify([
    input.useKind,
    input.userId,
    input.agentRegistrationId,
    input.sourceId,
    input.operationId,
    input.processingLocation,
    input.providerId,
    input.profileGeneration,
  ]);
}

/** A logical Source ID is also its permanent late-replay deletion barrier key. */
export function sourceDeletionBarrierKey(sourceId: string): string {
  if (sourceId.length === 0) throw new Error('source id must not be empty');
  return sourceId;
}
