import { z } from 'zod';

export const ControlledContextInputV1Schema = z
  .object({
    kind: z.literal('ControlledContextInputV1'),
    inputId: z.string().uuid(),
    programmeId: z.string().uuid(),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    reportedBy: z.literal('USER'),
  })
  .strict();

export type ControlledContextInputV1 = z.infer<typeof ControlledContextInputV1Schema>;

export function encodeControlledContextInput(value: ControlledContextInputV1): string {
  const text = JSON.stringify(ControlledContextInputV1Schema.parse(value));
  if (Buffer.byteLength(text, 'utf8') > 8_192) throw new Error('CONTROLLED_CONTEXT_INPUT_INVALID');
  return text;
}
