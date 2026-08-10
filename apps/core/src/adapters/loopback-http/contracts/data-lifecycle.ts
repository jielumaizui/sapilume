import { z } from 'zod';
import {
  DataUseKindSchema,
  ProcessingLocationSchema,
  DataUseRetentionPolicySchema,
} from '../../../modules/data-lifecycle/data-lifecycle-contract.js';

export const DataUseGrantViewSchema = z
  .object({
    permissionId: z.string().min(1),
    useKind: DataUseKindSchema,
    agentRegistrationId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    sourceId: z.string().min(1).nullable(),
    operationId: z.string().min(1).nullable(),
    processingLocation: ProcessingLocationSchema.nullable(),
    providerId: z.string().min(1).nullable(),
    profileGeneration: z.number().int().min(1).nullable(),
    state: z.enum(['active', 'revoked']),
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
    generation: z.number().int().min(1),
    grants: z.array(DataUseGrantViewSchema),
  })
  .strict();
export type DataUseOverview = z.infer<typeof DataUseOverviewSchema>;

/**
 * Standing scoped grant command from the browser. F1-04 (S-4): a
 * model-processing grant must name its exact provider/location/profile
 * generation — a wildcard grant for COGNITION_MODEL_PROCESSING is rejected
 * at the boundary; the other use kinds never carry model scope dimensions.
 */
export const DataUseGrantCommandSchema = z
  .object({
    useKind: DataUseKindSchema,
    projectId: z.string().min(1).nullable().default(null),
    agentRegistrationId: z.string().min(1).nullable().default(null),
    processingLocation: ProcessingLocationSchema.nullable().default(null),
    providerId: z.string().min(1).nullable().default(null),
    profileGeneration: z.number().int().min(1).nullable().default(null),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.useKind === 'COGNITION_MODEL_PROCESSING') {
      if (
        command.processingLocation === null ||
        command.providerId === null ||
        command.profileGeneration === null
      ) {
        context.addIssue({
          code: 'custom',
          path: ['providerId'],
          message:
            'a model-processing grant must name the exact processing location, provider and profile generation',
        });
      }
      return;
    }
    if (
      command.processingLocation !== null ||
      command.providerId !== null ||
      command.profileGeneration !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['useKind'],
        message: 'only model-processing grants carry provider, location or profile generation',
      });
    }
  });
export type DataUseGrantCommand = z.infer<typeof DataUseGrantCommandSchema>;

export const DataUseRevokeCommandSchema = z
  .object({ permissionId: z.string().min(1) })
  .strict();
export type DataUseRevokeCommand = z.infer<typeof DataUseRevokeCommandSchema>;

export const DataUsesCommandResponseSchema = z
  .object({ dataUses: z.array(DataUseOverviewSchema) })
  .strict();
export type DataUsesCommandResponse = z.infer<typeof DataUsesCommandResponseSchema>;

/** Content-free open run projection; it does not expose turn text or Context. */
export const AgentRunViewSchema = z
  .object({
    runId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    state: z.literal('OPEN'),
    runStopResult: z.literal('UNSUPPORTED_BY_CONNECTOR').nullable(),
  })
  .strict();
export type AgentRunView = z.infer<typeof AgentRunViewSchema>;

export const AgentRunsResponseSchema = z
  .object({ projectId: z.string().min(1), runs: z.array(AgentRunViewSchema).max(100) })
  .strict();
export type AgentRunsResponse = z.infer<typeof AgentRunsResponseSchema>;

export const AgentRunStopCommandSchema = z
  .object({ projectId: z.string().min(1) })
  .strict();
export type AgentRunStopCommand = z.infer<typeof AgentRunStopCommandSchema>;

export const AgentRunStopResponseSchema = z
  .object({
    runId: z.string().min(1),
    outcome: z.literal('UNSUPPORTED_BY_CONNECTOR'),
    detail: z.string().min(1),
  })
  .strict();
export type AgentRunStopResponse = z.infer<typeof AgentRunStopResponseSchema>;
