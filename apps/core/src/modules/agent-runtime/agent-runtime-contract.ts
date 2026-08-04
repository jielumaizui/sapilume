import { z } from 'zod';

/** AgentRuntime minimal seam records (F0-08). No prompt content is ever stored. */
export const RunCoordinationRecordSchema = z
  .object({
    runId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    agentSessionGeneration: z.number().int().min(1),
    projectId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    contextPermissionGeneration: z.number().int().min(1),
    observability: z.enum(['OBSERVABLE', 'UNOBSERVABLE']),
    state: z.enum(['OPEN', 'STOP_OBSERVED', 'ENDED']),
    runStopResult: z.string().nullable(),
  })
  .strict();
export type RunCoordinationRecord = z.infer<typeof RunCoordinationRecordSchema>;

export const ContextDeliveryOutcomeSchema = z.enum([
  'EMPTY_NO_CONSUMER',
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
  .strict();
export type ContextDeliveryResult = z.infer<typeof ContextDeliveryResultSchema>;

/**
 * The Context seam (F0-08): F1 plugs a real Context owner in here. The F0
 * implementation returns an empty pack with the EMPTY_NO_CONSUMER reason and
 * never fabricates cognition content.
 */
export interface ContextBuildRequest {
  readonly projectId: string;
  readonly agentRegistrationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
}

export interface ContextBuildResult {
  readonly content: string | null;
  readonly packIdentity: string | null;
  readonly outcome: 'EMPTY_NO_CONSUMER' | 'DELIVERED_EMPTY';
}

export interface ContextPort {
  buildContextPack(request: ContextBuildRequest): Promise<ContextBuildResult>;
}

/** F0-08: no Context module exists yet; the seam answers honestly empty. */
export class EmptyContextPort implements ContextPort {
  buildContextPack(): Promise<ContextBuildResult> {
    return Promise.resolve({ content: null, packIdentity: null, outcome: 'EMPTY_NO_CONSUMER' });
  }
}
