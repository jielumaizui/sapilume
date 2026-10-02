import { z } from 'zod';
import { AutonomyEnvelopeSchema } from '../../../modules/user-control/autonomy-envelope.js';
import { AutonomyModeSchema } from '../../../modules/user-control/autonomy-policy.js';
export { AUTONOMY_RECOMMENDED_BUDGET, AutonomyEnvelopeSchema, type AutonomyEnvelope } from '../../../modules/user-control/autonomy-envelope.js';
export { modelPurposesForProfileRole } from '../../../modules/user-control/model-purpose-catalog.js';

export const AutonomySetupCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    expectedProgrammeRevision: z.number().int().nonnegative(),
    mode: AutonomyModeSchema,
    envelope: AutonomyEnvelopeSchema,
  })
  .strict();
export type AutonomySetupCommand = z.infer<typeof AutonomySetupCommandSchema>;
export const AutonomySetupViewSchema = z
  .object({
    mode: AutonomyModeSchema,
    revision: z.number().int().nonnegative(),
    programmeRevision: z.number().int().nonnegative(),
    envelope: AutonomyEnvelopeSchema.nullable(),
    effectiveDailyCalls: z.number().int().min(0).max(20),
    availablePublicSearchAuthorization: z
      .object({
        authorizationId: z.string().uuid(),
        generation: z.number().int().positive(),
        allowAdmittedWeb: z.boolean(),
        declaredPublicSpanCount: z.number().int().min(0).max(128),
      })
      .strict()
      .nullable()
      .optional(),
    usage: z
      .object({
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
        learning: z
          .object({
            calls: z.number().int().nonnegative(),
            reservedTokens: z.number().nonnegative().nullable(),
            actualTokens: z.number().nonnegative().nullable(),
            computeMs: z.number().nonnegative(),
          })
          .strict(),
        tasks: z
          .object({ calls: z.number().int().nonnegative(), actualTokens: z.number().nonnegative().nullable(), computeMs: z.number().nonnegative().nullable() })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type AutonomySetupView = z.infer<typeof AutonomySetupViewSchema>;
