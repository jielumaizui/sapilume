import { z } from 'zod';

export const AcceptabilityJudgmentV1Schema = z
  .object({
    kind: z.literal('AcceptabilityJudgmentV1'),
    judgmentId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    unitId: z.string().min(1),
    validityGeneration: z.number().int().positive(),
    choice: z.enum(['ACCEPTABLE', 'UNACCEPTABLE', 'HARMFUL', 'UNKNOWN']),
    note: z.string().refine((value) => [...value].length <= 1_000),
    reportedBy: z.literal('USER'),
  })
  .strict();

export type AcceptabilityJudgmentV1 = z.infer<typeof AcceptabilityJudgmentV1Schema>;

export function encodeAcceptabilityJudgment(value: AcceptabilityJudgmentV1): string {
  const text = JSON.stringify(AcceptabilityJudgmentV1Schema.parse(value));
  if (Buffer.byteLength(text, 'utf8') > 8_192) throw new Error('EVOLUTION_JUDGMENT_INVALID');
  return text;
}
