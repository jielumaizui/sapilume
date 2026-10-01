import { z } from 'zod';

export const pureJsonLimits = Object.freeze({
  inputBytes: 1024 * 1024,
  outputBytes: 1024 * 1024,
  codeBytes: 128 * 1024,
  depth: 32,
  objectKeys: 1024,
  arrayItems: 10_000,
  heapBytes: 64 * 1024 * 1024,
  stackBytes: 512 * 1024,
  guestDeadlineMs: 2_000,
  childDeadlineMs: 5_000,
  ipcBytes: 2 * 1024 * 1024,
  diagnosticBytes: 16 * 1024,
  rssBytes: 256 * 1024 * 1024,
});

export const pureJsonFailureSchema = z.enum([
  'INVALID_INPUT',
  'INVALID_PROGRAM',
  'INVALID_OUTPUT',
  'PROGRAM_ERROR',
  'OUT_OF_MEMORY',
  'STACK_OVERFLOW',
  'DEADLINE',
  'CHILD_FAILED',
  'IPC_FAILED',
  'RESOURCE_LIMIT',
  'RESOURCE_OBSERVATION_FAILED',
  'TERMINATION_UNCONFIRMED',
  'CANCELLED',
  'RUNTIME_BUSY',
  'PLATFORM_UNAVAILABLE',
]);
export type PureJsonFailure = z.infer<typeof pureJsonFailureSchema>;

const identityFields = {
  version: z.literal('CAPABILITY_IPC_V1'),
  executionId: z.string().uuid(),
  nonce: z.string().regex(/^[a-f0-9]{64}$/u),
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/u),
};
export const quickJsRequestSchema = z
  .object({
    ...identityFields,
    payload: z
      .object({
        kind: z.literal('EXECUTE'),
        sourceUtf8: z.string().min(1),
        inputJson: z.string(),
        referenceTime: z.number().int().nonnegative().max(8_640_000_000_000_000),
        seed: z.number().int().nonnegative().max(0xffff_ffff),
      })
      .strict(),
  })
  .strict();
export type QuickJsRequest = z.infer<typeof quickJsRequestSchema>;
export const quickJsResponseSchema = z
  .object({
    ...identityFields,
    payload: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('RESULT'), outputJson: z.string() }).strict(),
      z.object({ kind: z.literal('ERROR'), code: pureJsonFailureSchema }).strict(),
    ]),
  })
  .strict();
export type QuickJsResponse = z.infer<typeof quickJsResponseSchema>;

/** Iterative validation of already parsed JSON; input never carries executable objects. */
export function validPureJsonInput(inputJson: string): boolean {
  if (Buffer.byteLength(inputJson) > pureJsonLimits.inputBytes) return false;
  let value: unknown;
  try {
    value = JSON.parse(inputJson);
  } catch {
    return false;
  }
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (next.depth > pureJsonLimits.depth) return false;
    if (next.value === null || typeof next.value !== 'object') {
      if (typeof next.value === 'number' && !Number.isFinite(next.value)) return false;
      continue;
    }
    if (Array.isArray(next.value) && next.value.length > pureJsonLimits.arrayItems) return false;
    const entries = Object.values(next.value);
    if (!Array.isArray(next.value) && entries.length > pureJsonLimits.objectKeys) return false;
    for (const entry of entries) pending.push({ value: entry, depth: next.depth + 1 });
  }
  return true;
}
