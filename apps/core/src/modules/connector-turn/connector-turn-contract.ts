import { z } from 'zod';

export const ConnectorTurnStateSchema = z.enum(['OPEN', 'ENDED', 'DELETED']);

export const ConnectorTurnRecordSchema = z
  .object({
    turnId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    agentSessionGeneration: z.number().int().min(1),
    projectId: z.string().min(1),
    projectResolution: z.enum(['EXACT', 'AUTHORIZED_DEFAULT']),
    capturePermissionGeneration: z.number().int().min(1).nullable(),
    contextPermissionGeneration: z.number().int().min(1).nullable(),
    deletionGenerationObserved: z.number().int().nonnegative(),
    lastStopCycle: z.number().int().nonnegative(),
    state: ConnectorTurnStateSchema,
  })
  .strict();

export type ConnectorTurnRecord = z.infer<typeof ConnectorTurnRecordSchema>;

export interface ConnectorTurnIdentity {
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
}

export interface ConversationIdentity {
  readonly turnId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly projectId: string;
}
