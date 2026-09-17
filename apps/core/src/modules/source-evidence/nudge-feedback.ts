import { z } from 'zod';

export const NudgeFeedbackV1Schema = z
  .object({
    kind: z.literal('NudgeFeedbackV1'),
    feedbackId: z.string().uuid(),
    presentationId: z.string().uuid(),
    rating: z.enum(['USEFUL', 'TOO_FREQUENT', 'MISSED_NEEDED_PROMPT', 'QUIET_BETTER', 'NORMAL_BETTER', 'BOTH_BAD', 'UNKNOWN']),
    note: z.string().refine((value) => [...value].length <= 1_000),
    reportedBy: z.literal('USER'),
  })
  .strict();

export type NudgeFeedbackV1 = z.infer<typeof NudgeFeedbackV1Schema>;

export function encodeNudgeFeedback(value: NudgeFeedbackV1): string {
  const text = JSON.stringify(NudgeFeedbackV1Schema.parse(value));
  if (Buffer.byteLength(text, 'utf8') > 8_192) throw new Error('EVOLUTION_NUDGE_FEEDBACK_INVALID');
  return text;
}
