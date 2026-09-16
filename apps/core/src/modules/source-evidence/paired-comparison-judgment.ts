import { z } from 'zod';

export const PairedComparisonJudgmentV1Schema = z
  .object({
    kind: z.literal('PairedComparisonJudgmentV1'),
    judgmentId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    unitId: z.string().min(1),
    validityGeneration: z.number().int().positive(),
    choice: z.enum(['A', 'B', 'TIE', 'BOTH_BAD', 'UNKNOWN']),
    note: z.string().refine((value) => [...value].length <= 1_000),
    reportedBy: z.literal('USER'),
  })
  .strict();

export type PairedComparisonJudgmentV1 = z.infer<typeof PairedComparisonJudgmentV1Schema>;

export function encodePairedComparisonJudgment(value: PairedComparisonJudgmentV1): string {
  const text = JSON.stringify(PairedComparisonJudgmentV1Schema.parse(value));
  if (Buffer.byteLength(text, 'utf8') > 8_192) throw new Error('EVOLUTION_JUDGMENT_INVALID');
  return text;
}
