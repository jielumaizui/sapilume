import { z } from 'zod';

/**
 * F0 data uses. Each use is granted or revoked independently; HISTORY_READ
 * and other uses join only when their real consumer ships (implementation
 * plan §2.3 / §10 F0-02).
 */
export const DataUseKindSchema = z.enum(['NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY']);
export type DataUseKind = z.infer<typeof DataUseKindSchema>;

export const DATA_USE_KINDS = DataUseKindSchema.options;

export const DataUseStateSchema = z.enum(['granted', 'revoked']);
export type DataUseState = z.infer<typeof DataUseStateSchema>;

export const DataUsePermissionViewSchema = z
  .object({
    useKind: DataUseKindSchema,
    state: DataUseStateSchema,
    generation: z.number().int().min(1),
  })
  .strict();
export type DataUsePermissionView = z.infer<typeof DataUsePermissionViewSchema>;

/** Canonical deletion-target key for a conversation source. NUL-separated so
 * the parts can never be ambiguous. */
export function sourceTargetKey(input: {
  turnId: string;
  agentRegistrationId: string;
  connectorInstallationId: string;
  nativeSessionId: string;
  nativeTurnId: string;
  projectId: string;
}): string {
  return [
    input.turnId,
    input.agentRegistrationId,
    input.connectorInstallationId,
    input.nativeSessionId,
    input.nativeTurnId,
    input.projectId,
  ].join('\u0000');
}

export function parseSourceTargetKey(targetKey: string): {
  turnId: string;
  agentRegistrationId: string;
  connectorInstallationId: string;
  nativeSessionId: string;
  nativeTurnId: string;
  projectId: string;
} | null {
  const parts = targetKey.split('\u0000');
  if (parts.length !== 6 || parts.some((part) => part.length === 0)) {
    return null;
  }
  const [
    turnId,
    agentRegistrationId,
    connectorInstallationId,
    nativeSessionId,
    nativeTurnId,
    projectId,
  ] = parts;
  if (
    turnId === undefined ||
    agentRegistrationId === undefined ||
    connectorInstallationId === undefined ||
    nativeSessionId === undefined ||
    nativeTurnId === undefined ||
    projectId === undefined
  ) {
    return null;
  }
  return {
    turnId,
    agentRegistrationId,
    connectorInstallationId,
    nativeSessionId,
    nativeTurnId,
    projectId,
  };
}

/**
 * Identity used by databases created before ConnectorTurn became canonical.
 * It is accepted only while projecting an existing Tombstone during restore;
 * new deletion requests always use the six-part turn-scoped key above.
 */
export interface LegacySourceIdentity {
  readonly agentRegistrationId: string;
  readonly nativeSessionId: string;
}

export function parseLegacySourceTargetKey(targetKey: string): LegacySourceIdentity | null {
  const parts = targetKey.split('\u0000');
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    return null;
  }
  const [agentRegistrationId, nativeSessionId] = parts;
  if (agentRegistrationId === undefined || nativeSessionId === undefined) {
    return null;
  }
  return { agentRegistrationId, nativeSessionId };
}
