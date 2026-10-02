import { z } from 'zod';

export const REVIEW_QUESTION_VERSION = 'review-question-v1';
const taskTargetFields = { problemId: z.string().uuid(), episodeId: z.string().uuid(), executionId: z.string().uuid() };
export const ReviewTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('JUDGMENT_REVISION'), judgmentRevisionId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('OUTCOME_REF'), outcomeOwner: z.literal('SOURCE_EVIDENCE'), outcomeRef: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('EPISODE'), ...taskTargetFields }).strict(),
  z.object({ kind: z.literal('EXECUTION'), ...taskTargetFields }).strict(),
]);
export type ReviewTarget = z.infer<typeof ReviewTargetSchema>;
export const QuestionIntentSchema = z
  .object({
    version: z.literal(REVIEW_QUESTION_VERSION),
    targetVariable: z.string().min(1).max(400),
    missingReason: z.string().min(1).max(1000),
    answerBranches: z
      .array(
        z
          .object({ condition: z.string().min(1).max(400), action: z.enum(['KEEP_STANDARD', 'REVIEW_STANDARD', 'RECORD_TASK_OUTCOME', 'KEEP_UNKNOWN']) })
          .strict(),
      )
      .min(2)
      .max(4),
    answerability: z.enum(['OBSERVABLE', 'UNOBSERVABLE']),
    burden: z.enum(['LOW', 'MEDIUM', 'HIGH']),
    impact: z.enum(['DECISION', 'FOLLOW_UP']),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(24),
  })
  .strict();
export type QuestionIntent = z.infer<typeof QuestionIntentSchema>;
export const ReviewQuestionSchema = z.object({ zh: z.string().min(1).max(160), en: z.string().min(1).max(240) }).strict();
export type ReviewQuestion = z.infer<typeof ReviewQuestionSchema>;
export interface ReviewQuestionRequest {
  readonly requestId: string;
  readonly target: ReviewTarget;
  readonly intent: QuestionIntent;
  readonly spans: readonly { readonly evidenceSpanId: string; readonly role: 'USER'; readonly quote: string }[];
}
export const ReviewQuestionResultSchema = z
  .object({
    targetVariable: z.string().min(1).max(400),
    question: ReviewQuestionSchema.nullable(),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(24),
  })
  .strict();
export type ReviewQuestionResult = z.infer<typeof ReviewQuestionResultSchema>;
