import { z } from 'zod';

/** SourceEvidence domain records (internal; browser read models arrive later). */
export const SourceRecordSchema = z
  .object({
    sourceId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    sourceGeneration: z.number().int().min(1),
  })
  .strict();
export type SourceRecord = z.infer<typeof SourceRecordSchema>;

export const SourceRevisionRecordSchema = z
  .object({
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    revisionSeq: z.number().int().min(1),
    eventKind: z.enum(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']),
    role: z.enum(['user', 'assistant']),
    nativeTurnId: z.string().min(1),
    stopCycle: z.number().int().min(1).nullable(),
    contentId: z.string().min(1),
  })
  .strict();
export type SourceRevisionRecord = z.infer<typeof SourceRevisionRecordSchema>;

/** Narrow read port: DataLifecycle's current deletion barrier for a target. */
export interface DeletionBarrier {
  readonly generation: number;
  readonly sourceGeneration: number;
}

export interface DeletionBarrierPort {
  deletionBarrierFor(targetType: 'source', targetKey: string): DeletionBarrier | null;
}
