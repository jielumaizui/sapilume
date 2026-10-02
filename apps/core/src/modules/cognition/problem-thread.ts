import { z } from 'zod';

export const ProblemSourceRefSchema = z
  .object({
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
  })
  .strict();
export type ProblemSourceRef = z.infer<typeof ProblemSourceRefSchema>;
export const ProblemClassSchema = z.enum(['GENERAL', 'CHANGE_EXPLANATION_V1']);
export type ProblemClass = z.infer<typeof ProblemClassSchema>;

export const CreateProblemSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    question: z.string().min(1).max(4_000),
    sourceRefs: z.array(ProblemSourceRefSchema).max(20),
    problemClass: ProblemClassSchema.optional(),
  })
  .strict();
export type CreateProblem = z.infer<typeof CreateProblemSchema>;

export const ProblemThreadSchema = z
  .object({
    problemId: z.string().uuid(),
    userId: z.string().min(1),
    commandId: z.string().min(1),
    question: z.string().max(4000).nullable(),
    problemClass: ProblemClassSchema,
    goalSourceId: z.string().nullable(),
    goalSourceRevisionId: z.string().nullable(),
    goalEvidenceSpanId: z.string().nullable(),
    revision: z.number().int().positive(),
    status: z.enum(['OPEN', 'WAITING_EVIDENCE', 'RESOLVED', 'PAUSED', 'CLOSED']),
    latestEpisodeId: z.string().uuid().nullable(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
  })
  .strict();
export type ProblemThread = z.infer<typeof ProblemThreadSchema>;
