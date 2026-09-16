import { z } from 'zod';

export const TaskOutcomeFeedbackV1Schema = z
  .object({
    kind: z.literal('TaskOutcomeFeedbackV1'),
    feedbackId: z.string().uuid(),
    runIds: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .refine((ids) => new Set(ids).size === ids.length),
    primaryExposureId: z.string().min(1).nullable(),
    contextHelpfulness: z.enum(['HELPFUL', 'NOT_HELPFUL', 'HARMFUL', 'UNSURE']).nullable(),
    taskOutcome: z.enum(['ACHIEVED', 'PARTIAL', 'NOT_ACHIEVED', 'UNKNOWN']).nullable(),
    reasonCodes: z
      .array(z.enum(['MISSING_CONTEXT', 'IRRELEVANT_CONTEXT', 'WRONG_INFORMATION', 'TOO_LONG', 'TOO_SLOW', 'OTHER']))
      .max(3)
      .refine((codes) => new Set(codes).size === codes.length),
    itemJudgments: z
      .array(
        z
          .object({
            packId: z.string().min(1).nullable(),
            cognitiveRevisionId: z.string().min(1),
            judgment: z.enum(['NEEDED_NOT_PROVIDED', 'PROVIDED_IRRELEVANT', 'CONTENT_INCORRECT']),
          })
          .strict(),
      )
      .max(3),
    note: z.string().refine((note) => [...note].length <= 1_000),
    reportedBy: z.literal('USER'),
  })
  .strict();

export type TaskOutcomeFeedbackV1 = z.infer<typeof TaskOutcomeFeedbackV1Schema>;

export function encodeTaskOutcomeFeedback(value: TaskOutcomeFeedbackV1): string {
  const parsed = TaskOutcomeFeedbackV1Schema.parse(value);
  const text = JSON.stringify(parsed);
  if (Buffer.byteLength(text, 'utf8') > 8_192) throw new Error('RUN_FEEDBACK_INVALID');
  return text;
}
