import { z } from 'zod';
import {
  DataUseKindSchema,
  ProcessingLocationSchema,
  DataUseRetentionPolicySchema,
} from '../../../modules/data-lifecycle/data-lifecycle-contract.js';

export const DataUseGrantViewSchema = z.object({
  permissionId: z.string().min(1),
  useKind: DataUseKindSchema,
  agentRegistrationId: z.string().min(1).nullable(),
  sourceId: z.string().min(1).nullable(),
  operationId: z.string().min(1).nullable(),
  processingLocation: ProcessingLocationSchema.nullable(),
  providerId: z.string().min(1).nullable(),
  profileGeneration: z.number().int().min(1).nullable(),
  state: z.enum(['granted', 'revoked']),
  generation: z.number().int().min(1),
  retentionPolicy: DataUseRetentionPolicySchema,
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
}).strict();
export type DataUseGrantView = z.infer<typeof DataUseGrantViewSchema>;

export const DataUseOverviewSchema = z.object({
  useKind: DataUseKindSchema,
  /** Zero is the honest pre-grant epoch; durable grants themselves start at one. */
  generation: z.number().int().nonnegative(),
  grants: z.array(DataUseGrantViewSchema),
}).strict();
export type DataUseOverview = z.infer<typeof DataUseOverviewSchema>;

export const DataUseGrantCommandSchema = z.object({
  useKind: DataUseKindSchema,
  agentRegistrationId: z.string().min(1).nullable().default(null),
  processingLocation: ProcessingLocationSchema.nullable().default(null),
  providerId: z.string().min(1).nullable().default(null),
  profileGeneration: z.number().int().min(1).nullable().default(null),
}).strict().superRefine((command, context) => {
  const isModel = command.useKind === 'MODEL_PROCESSING';
  if (command.useKind === 'CONTEXT_DELIVERY' && command.agentRegistrationId === null) {
    context.addIssue({
      code: 'custom',
      path: ['agentRegistrationId'],
      message: 'context delivery requires one receiving Agent registration',
    });
  }
  const completeModelScope = command.processingLocation !== null
    && command.providerId !== null
    && command.profileGeneration !== null;
  if (isModel && !completeModelScope) {
    context.addIssue({
      code: 'custom',
      path: ['providerId'],
      message: 'model processing requires the exact location, provider and profile generation',
    });
  }
  if (!isModel && (command.processingLocation !== null
    || command.providerId !== null
    || command.profileGeneration !== null)) {
    context.addIssue({
      code: 'custom',
      path: ['useKind'],
      message: 'only model processing carries provider scope',
    });
  }
});
export type DataUseGrantCommand = z.infer<typeof DataUseGrantCommandSchema>;

export const DataUseRevokeCommandSchema = z.object({ permissionId: z.string().min(1) }).strict();
export const DataUsesCommandResponseSchema = z.object({
  dataUses: z.array(DataUseOverviewSchema),
}).strict();

export const AgentRunViewSchema = z.object({
  runId: z.string().min(1),
  agentRegistrationId: z.string().min(1),
  state: z.literal('OPEN'),
  runStopResult: z.literal('UNSUPPORTED_BY_CONNECTOR').nullable(),
}).strict();
export const AgentRunsResponseSchema = z.object({
  runs: z.array(AgentRunViewSchema).max(100),
}).strict();
export type AgentRunsResponse = z.infer<typeof AgentRunsResponseSchema>;
export const AgentRunStopCommandSchema = z.object({ confirm: z.literal(true) }).strict();
export const AgentRunStopResponseSchema = z.object({
  runId: z.string().min(1),
  outcome: z.literal('UNSUPPORTED_BY_CONNECTOR'),
  detail: z.string().min(1),
}).strict();
