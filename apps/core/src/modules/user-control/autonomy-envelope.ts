import { z } from 'zod';
import { MODEL_PROCESSING_PURPOSES, modelPurposesForProfileRole, type ModelProcessingPurpose } from './model-purpose-catalog.js';
import { ModelRoleSchema } from './user-control-contract.js';

export const AutonomyEnvelopeSchema = z
  .object({
    version: z.literal('autonomy-envelope-v1'),
    sourceScope: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('ALL_CURRENT_AND_FUTURE') }).strict(),
      z.object({ kind: z.literal('SOURCE_SET'), sourceIds: z.array(z.string().min(1)).min(1).max(128) }).strict(),
    ]),
    agentRegistrationIds: z.array(z.string().min(1)).max(32),
    models: z
      .array(
        z
          .object({
            role: ModelRoleSchema,
            profileId: z.string().min(1),
            generation: z.number().int().positive(),
            purposes: z.array(z.enum(MODEL_PROCESSING_PURPOSES)).min(1).max(MODEL_PROCESSING_PURPOSES.length),
          })
          .strict(),
      )
      .max(3),
    capabilityLearning: z.boolean(),
    useQualifiedCapabilities: z.boolean(),
    automaticActivation: z.boolean(),
    publicSearchAuthorization: z
      .object({ authorizationId: z.string().min(1), generation: z.number().int().positive() })
      .strict()
      .nullable(),
    dailyModelCalls: z.number().int().min(0).max(20),
    dailyTokens: z.number().int().min(0).max(2_000_000),
    dailyComputeMs: z.number().int().min(0).max(3_600_000),
    dailyProactiveQuestions: z.number().int().min(0).max(1),
  })
  .strict()
  .superRefine((envelope, context) => {
    const unique = (values: readonly string[]) => new Set(values).size === values.length;
    if (
      !unique(envelope.agentRegistrationIds) ||
      !unique(envelope.models.map((model) => model.role)) ||
      envelope.models.some((model) => !unique(model.purposes))
    )
      context.addIssue({ code: 'custom', message: 'source, Agent and model selections must be unique' });
    if (envelope.sourceScope.kind === 'SOURCE_SET' && !unique(envelope.sourceScope.sourceIds))
      context.addIssue({ code: 'custom', message: 'source selections must be unique' });
    if (envelope.models.some((model) => model.purposes.some((purpose) => !modelPurposesForProfileRole(model.role).includes(purpose))))
      context.addIssue({ code: 'custom', message: 'model purposes must match the selected role' });
    if (envelope.automaticActivation && (!envelope.capabilityLearning || !envelope.useQualifiedCapabilities))
      context.addIssue({ code: 'custom', message: 'automatic activation requires learning and validated use' });
  });
export type AutonomyEnvelope = z.infer<typeof AutonomyEnvelopeSchema>;

export const AUTONOMY_RECOMMENDED_BUDGET = { dailyModelCalls: 8, dailyTokens: 40_000, dailyComputeMs: 60_000, dailyProactiveQuestions: 1 } as const;

export function autonomySourceSelected(envelope: AutonomyEnvelope, sourceId: string): boolean {
  return envelope.sourceScope.kind === 'ALL_CURRENT_AND_FUTURE' || envelope.sourceScope.sourceIds.includes(sourceId);
}

export function autonomyModelSelected(envelope: AutonomyEnvelope, profileId: string, generation: number, purpose: ModelProcessingPurpose): boolean {
  return envelope.models.some((model) => model.profileId === profileId && model.generation === generation && model.purposes.includes(purpose));
}
