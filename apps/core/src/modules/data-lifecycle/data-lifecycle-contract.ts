import { z } from 'zod';

/**
 * F1 data uses (implementation plan §9.2). Each use kind has its own
 * permission epoch; a request is eligible only when an active grant covers
 * the complete request scope, otherwise the use is denied by default.
 * HISTORY_READ and other uses join only when their real consumer ships.
 */
export const DataUseKindSchema = z.enum([
  'NEW_CONVERSATION_CAPTURE',
  'CONTEXT_DELIVERY',
  'MANUAL_FILE_IMPORT',
  'COGNITION_MODEL_PROCESSING',
]);
export type DataUseKind = z.infer<typeof DataUseKindSchema>;

export const DATA_USE_KINDS = DataUseKindSchema.options;

export const ProcessingLocationSchema = z.enum(['LOCAL', 'REMOTE']);
export type ProcessingLocation = z.infer<typeof ProcessingLocationSchema>;

/** F1 evidence retention default: kept until the user deletes it. */
export const DataUseRetentionPolicySchema = z.enum(['KEEP_UNTIL_USER_DELETES']);
export type DataUseRetentionPolicy = z.infer<typeof DataUseRetentionPolicySchema>;

/**
 * The complete request scope an eligibility check matches against. A null
 * dimension means the request does not involve it; a grant with that
 * dimension set never covers a request that leaves it null.
 */
export const DataUseScopeSchema = z
  .object({
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    sourceId: z.string().min(1).nullable(),
    operationId: z.string().min(1).nullable(),
    processingLocation: ProcessingLocationSchema.nullable(),
    providerId: z.string().min(1).nullable(),
    profileGeneration: z.number().int().min(1).nullable(),
  })
  .strict();
export type DataUseScope = z.infer<typeof DataUseScopeSchema>;

export const DataUseGrantStateSchema = z.enum(['active', 'revoked']);
export type DataUseGrantState = z.infer<typeof DataUseGrantStateSchema>;

/**
 * One scoped authorization. Null scope fields are unrestricted: a user-wide
 * grant covers every request of its use kind, while a fully scoped grant
 * covers only the exact Agent/Project/Source/operation/provider/location/
 * profile generation it names.
 */
export const DataUseGrantSchema = z
  .object({
    permissionId: z.string().min(1),
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    sourceId: z.string().min(1).nullable(),
    operationId: z.string().min(1).nullable(),
    processingLocation: ProcessingLocationSchema.nullable(),
    providerId: z.string().min(1).nullable(),
    profileGeneration: z.number().int().min(1).nullable(),
    state: DataUseGrantStateSchema,
    /** The use-kind epoch this grant's state last changed on. */
    generation: z.number().int().min(1),
    retentionPolicy: DataUseRetentionPolicySchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DataUseGrant = z.infer<typeof DataUseGrantSchema>;

/** Grant command: every omitted scope dimension stays unrestricted (null). */
export const GrantDataUseCommandSchema = z
  .object({
    useKind: DataUseKindSchema,
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable().default(null),
    projectId: z.string().min(1).nullable().default(null),
    sourceId: z.string().min(1).nullable().default(null),
    operationId: z.string().min(1).nullable().default(null),
    processingLocation: ProcessingLocationSchema.nullable().default(null),
    providerId: z.string().min(1).nullable().default(null),
    profileGeneration: z.number().int().min(1).nullable().default(null),
    retentionPolicy: DataUseRetentionPolicySchema.default('KEEP_UNTIL_USER_DELETES'),
  })
  .strict();
export type GrantDataUseCommand = z.input<typeof GrantDataUseCommandSchema>;
export type ParsedGrantDataUseCommand = z.output<typeof GrantDataUseCommandSchema>;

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

/**
 * The durable delete-barrier key. Conversation sources retain their capture
 * identity so late events and replay are rejected before a new Source row can
 * exist; a manual file has no such identity, so its canonical source id is
 * the only non-ambiguous barrier key.
 */
export function sourceDeletionBarrierKey(input: {
  sourceId: string;
  conversation: {
    turnId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    projectId: string;
  } | null;
}): string {
  return input.conversation === null ? input.sourceId : sourceTargetKey(input.conversation);
}

/**
 * An opaque, collision-free identity for the one authorization scope a
 * REVOKE_USE operation covers. It contains identifiers only; permission
 * generation remains a separate operation fact so a later re-grant cannot be
 * mistaken for the earlier revoke.
 */
export function dataUseScopeTargetKey(input: {
  useKind: DataUseKind;
  userId: string;
  agentRegistrationId: string | null;
  projectId: string | null;
  sourceId: string | null;
  operationId: string | null;
  processingLocation: ProcessingLocation | null;
  providerId: string | null;
  profileGeneration: number | null;
}): string {
  return JSON.stringify([
    input.useKind,
    input.userId,
    input.agentRegistrationId,
    input.projectId,
    input.sourceId,
    input.operationId,
    input.processingLocation,
    input.providerId,
    input.profileGeneration,
  ]);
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
