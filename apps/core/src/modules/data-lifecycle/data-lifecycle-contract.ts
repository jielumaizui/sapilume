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

export const DeletionTargetTypeSchema = z.enum(['source']);
export type DeletionTargetType = z.infer<typeof DeletionTargetTypeSchema>;

export const DeletionBarrierSchema = z
  .object({
    generation: z.number().int().min(1),
    sourceGeneration: z.number().int().min(0),
  })
  .strict();

/** Canonical deletion-target key for a conversation source. NUL-separated so
 * the parts can never be ambiguous. */
export function sourceTargetKey(agentRegistrationId: string, nativeSessionId: string): string {
  return `${agentRegistrationId}\u0000${nativeSessionId}`;
}
