import { z } from 'zod';

/** AgentRuntime coordination records. No prompt content is ever stored. */
export const RunCoordinationRecordSchema = z
  .object({
    runId: z.string().min(1),
    turnId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    agentSessionGeneration: z.number().int().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    contextPermissionGeneration: z.number().int().min(1),
    deletionGenerationObserved: z.number().int().nonnegative(),
    observability: z.enum(['OBSERVABLE', 'UNOBSERVABLE']),
    state: z.enum(['OPEN', 'STOP_OBSERVED', 'ENDED']),
    runStopResult: z.string().nullable(),
  })
  .strict();
export type RunCoordinationRecord = z.infer<typeof RunCoordinationRecordSchema>;

export const ContextDeliveryOutcomeSchema = z.enum([
  'PREPARED',
  'EMPTY',
  'TIMEOUT',
  'INDEX_STALE',
  'UNAVAILABLE',
  'REJECTED',
]);
export type ContextDeliveryOutcome = z.infer<typeof ContextDeliveryOutcomeSchema>;

export const CommittedContextDeliveryOutcomeSchema = z.enum([
  'PREPARED',
  'EMPTY',
  'INDEX_STALE',
  'UNAVAILABLE',
  'REJECTED',
]);
export type CommittedContextDeliveryOutcome = z.infer<
  typeof CommittedContextDeliveryOutcomeSchema
>;

export const ContextDeliveryResultSchema = z
  .object({
    deliveryId: z.string().min(1),
    runId: z.string().min(1),
    outcome: CommittedContextDeliveryOutcomeSchema,
    contextPackIdentity: z.string().min(1).nullable(),
    durationMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((result, context) => {
    const carriesPack =
      result.outcome === 'PREPARED' || result.outcome === 'EMPTY';
    if (carriesPack !== (result.contextPackIdentity !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['contextPackIdentity'],
        message: carriesPack
          ? 'a delivered Context result requires a pack identity'
          : 'a non-delivery Context result cannot carry a pack identity',
      });
    }
  });
export type ContextDeliveryResult = z.infer<typeof ContextDeliveryResultSchema>;
