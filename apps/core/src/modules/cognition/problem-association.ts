import { z } from 'zod';
import { ProblemSourceRefSchema } from './problem-thread.js';

export const CorrectProblemAssociationSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    episodeId: z.string().uuid(),
    fromProblemId: z.string().uuid(),
    toProblemId: z.string().uuid(),
    expectedEpisodeRevision: z.number().int().positive(),
    expectedFromProblemRevision: z.number().int().positive(),
    expectedToProblemRevision: z.number().int().positive(),
    explanation: z.string().min(1).max(4000),
  })
  .strict();
export type CorrectProblemAssociation = z.infer<typeof CorrectProblemAssociationSchema>;
export const ProblemEpisodeAssociationSchema = z
  .object({
    episodeId: z.string().uuid(),
    problemId: z.string().uuid(),
    revision: z.number().int().positive(),
    executionId: z.string().uuid().nullable(),
    originalExecutionProblemId: z.string().uuid().nullable(),
    originKind: z.enum(['WORKSHOP', 'AGENT_TURN', 'HISTORY_EVIDENCE']),
    outcomeState: z.enum(['SATISFIED', 'UNSATISFIED', 'UNKNOWN']),
    associationValid: z.boolean(),
    createdAtMs: z.number().int(),
  })
  .strict();
export const ProblemEpisodePageSchema = z
  .object({
    items: z.array(ProblemEpisodeAssociationSchema).max(50),
    nextCursor: z.object({ createdAtMs: z.number().int(), episodeId: z.string().uuid() }).strict().nullable(),
  })
  .strict();
export const ProblemAssociationReceiptSchema = z
  .object({
    commandId: z.string(),
    episodeId: z.string().uuid(),
    fromProblemId: z.string().uuid(),
    toProblemId: z.string().uuid(),
    acceptedEpisodeRevision: z.number().int().positive(),
    evidence: ProblemSourceRefSchema,
  })
  .strict();
