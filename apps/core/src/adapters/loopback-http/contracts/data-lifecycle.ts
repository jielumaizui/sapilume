import { z } from 'zod';
import {
  DATA_USE_DIMENSION_ANY,
  DataUseKindSchema,
  DataUseRetentionPolicySchema,
  DataUseScopeSchema,
} from '../../../modules/data-lifecycle/data-lifecycle-contract.js';

export const DataUseGrantViewSchema = z
  .object({
    permissionId: z.string().min(1),
    useKind: DataUseKindSchema,
    scope: DataUseScopeSchema,
    state: z.enum(['granted', 'revoked']),
    generation: z.number().int().min(1),
    retentionPolicy: DataUseRetentionPolicySchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DataUseGrantView = z.infer<typeof DataUseGrantViewSchema>;

export const DataUseOverviewSchema = z
  .object({
    useKind: DataUseKindSchema,
    /** Zero is the honest pre-grant epoch; durable grants themselves start at one. */
    generation: z.number().int().nonnegative(),
    grants: z.array(DataUseGrantViewSchema),
  })
  .strict();
export type DataUseOverview = z.infer<typeof DataUseOverviewSchema>;

const scopeShape = DataUseScopeSchema.shape;

export const DataUseGrantCommandSchema = z
  .object({
    useKind: DataUseKindSchema,
    agent: scopeShape.agent.default(DATA_USE_DIMENSION_ANY),
    processingLocation: scopeShape.processingLocation.default(DATA_USE_DIMENSION_ANY),
    provider: scopeShape.provider.default(DATA_USE_DIMENSION_ANY),
    profileGeneration: scopeShape.profileGeneration.default(DATA_USE_DIMENSION_ANY),
    modelRole: scopeShape.modelRole.default(DATA_USE_DIMENSION_ANY),
    modelPurpose: scopeShape.modelPurpose.default(DATA_USE_DIMENSION_ANY),
    destinationFingerprint: scopeShape.destinationFingerprint.default(DATA_USE_DIMENSION_ANY),
  })
  .strict()
  .superRefine((command, context) => {
    const isModel = command.useKind === 'MODEL_PROCESSING';
    if ((command.useKind === 'CONTEXT_DELIVERY' || command.useKind === 'CONVERSATION_HISTORY_READ') && command.agent.mode !== 'EXACT') {
      context.addIssue({
        code: 'custom',
        path: ['agent'],
        message: 'this data use requires one exact Agent registration',
      });
    }
    const completeModelScope =
      command.processingLocation.mode === 'EXACT' &&
      command.provider.mode === 'EXACT' &&
      command.profileGeneration.mode === 'EXACT' &&
      command.modelRole.mode === 'EXACT' &&
      command.modelPurpose.mode === 'EXACT' &&
      command.destinationFingerprint.mode === 'EXACT';
    if (isModel && !completeModelScope) {
      context.addIssue({
        code: 'custom',
        path: ['provider'],
        message: 'model processing requires exact role, purpose, profile generation and destination',
      });
    }
    if (
      !isModel &&
      (command.processingLocation.mode === 'EXACT' ||
        command.provider.mode === 'EXACT' ||
        command.profileGeneration.mode === 'EXACT' ||
        command.modelRole.mode === 'EXACT' ||
        command.modelPurpose.mode === 'EXACT' ||
        command.destinationFingerprint.mode === 'EXACT')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['useKind'],
        message: 'only model processing carries provider scope',
      });
    }
  });
export type DataUseGrantCommand = z.infer<typeof DataUseGrantCommandSchema>;

export const DataUseRevokeCommandSchema = z.object({ permissionId: z.string().min(1) }).strict();
export const DataUsesCommandResponseSchema = z
  .object({
    dataUses: z.array(DataUseOverviewSchema),
  })
  .strict();

export const DataUseGrantHistoryResponseSchema = z
  .object({
    grants: z.array(DataUseGrantViewSchema).max(100),
    nextCursor: z.string().min(1).max(1_024).nullable(),
  })
  .strict();
export type DataUseGrantHistoryResponse = z.infer<typeof DataUseGrantHistoryResponseSchema>;

export const AgentRunViewSchema = z
  .object({
    runId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    state: z.literal('OPEN'),
    runStopResult: z.literal('UNSUPPORTED_BY_CONNECTOR').nullable(),
  })
  .strict();
export const AgentRunsResponseSchema = z
  .object({
    runs: z.array(AgentRunViewSchema).max(100),
  })
  .strict();
export type AgentRunsResponse = z.infer<typeof AgentRunsResponseSchema>;
export const AgentRunStopCommandSchema = z.object({ confirm: z.literal(true) }).strict();
export const AgentRunStopResponseSchema = z
  .object({
    runId: z.string().min(1),
    outcome: z.literal('UNSUPPORTED_BY_CONNECTOR'),
    detail: z.string().min(1),
  })
  .strict();
