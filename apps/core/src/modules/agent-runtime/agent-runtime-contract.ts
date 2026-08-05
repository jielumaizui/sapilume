import { z } from 'zod';

/** AgentRuntime minimal seam records (F0-08). No prompt content is ever stored. */
export const RunCoordinationRecordSchema = z
  .object({
    runId: z.string().min(1),
    turnId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    agentSessionGeneration: z.number().int().min(1),
    projectId: z.string().min(1),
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
  'EMPTY_NO_CONSUMER',
  'DELIVERED',
  'TRUNCATED',
  'DELIVERED_EMPTY',
  'DENIED',
  'TIMEOUT',
  'LIMIT_EXCEEDED',
]);
export type ContextDeliveryOutcome = z.infer<typeof ContextDeliveryOutcomeSchema>;

export const ContextDeliveryResultSchema = z
  .object({
    deliveryId: z.string().min(1),
    runId: z.string().min(1),
    outcome: ContextDeliveryOutcomeSchema,
    contextPackIdentity: z.string().min(1).nullable(),
    durationMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((result, context) => {
    const carriesPack = result.outcome === 'DELIVERED' || result.outcome === 'TRUNCATED';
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

/**
 * The Context seam (F0-08): F1 plugs a real Context owner in here. The F0
 * implementation returns an empty pack with the EMPTY_NO_CONSUMER reason and
 * never fabricates cognition content.
 */
export interface ContextBuildRequest {
  readonly userId: string;
  readonly projectId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly taskText: string;
  readonly currentCwd: string | null;
  readonly deletionGenerationObserved: number;
}

export const ContextBuildResultSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('EMPTY_NO_CONSUMER'),
      content: z.null(),
      packIdentity: z.null(),
    })
    .strict(),
  z
    .object({
      outcome: z.literal('DELIVERED'),
      content: z.string(),
      packIdentity: z.string().min(1),
    })
    .strict(),
  z
    .object({
      outcome: z.literal('TRUNCATED'),
      content: z.string(),
      packIdentity: z.string().min(1),
    })
    .strict(),
]);
export type ContextBuildResult = z.infer<typeof ContextBuildResultSchema>;

export interface ContextPort {
  buildContextPack(request: ContextBuildRequest): Promise<ContextBuildResult>;
  readFrozenContextPack(packIdentity: string): Promise<string | null>;
}

/** F0-08: no Context module exists yet; the seam answers honestly empty. */
export class EmptyContextPort implements ContextPort {
  buildContextPack(): Promise<ContextBuildResult> {
    return Promise.resolve({ content: null, packIdentity: null, outcome: 'EMPTY_NO_CONSUMER' });
  }

  readFrozenContextPack(): Promise<null> {
    return Promise.resolve(null);
  }
}
