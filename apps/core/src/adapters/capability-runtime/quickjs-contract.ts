import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { discriminatedUnion as zDiscriminatedUnion, enum as zEnum, literal as zLiteral, number as zNumber, object as zObject, string as zString } from 'zod';
import {
  ApplicabilityGuardContextSchema,
  ApplicabilityGuardVerdictSchema,
  applicabilityGuardLimits,
  CAPABILITY_GUARD_BYTES,
} from '../../modules/action/applicability-guard-contract.js';
import type { PureComputationPurpose } from '../../modules/action/pure-computation.js';

/** Build-time snapshot and every child must use the same V8 flags. */
export const quickJsChildV8Flags = Object.freeze(['--stack-size=4096', '--max-old-space-size=128']);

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

export const pureJsonFailureSchema = zEnum([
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
  version: zLiteral('CAPABILITY_IPC_V2'),
  purpose: zEnum(['COMPUTE', 'GUARD']),
  executionId: zString().uuid(),
  nonce: zString().regex(/^[a-f0-9]{64}$/u),
  inputDigest: zString().regex(/^[a-f0-9]{64}$/u),
};
export const quickJsRequestSchema = zObject({
  ...identityFields,
  payload: zObject({
    kind: zLiteral('EXECUTE'),
    sourceUtf8: zString().min(1),
    inputJson: zString(),
    referenceTime: zNumber().int().nonnegative().max(8_640_000_000_000_000),
    seed: zNumber().int().nonnegative().max(0xffff_ffff),
  }).strict(),
}).strict();
export type QuickJsRequest = z.infer<typeof quickJsRequestSchema>;
export const quickJsResponseSchema = zObject({
  ...identityFields,
  payload: zDiscriminatedUnion('kind', [
    zObject({ kind: zLiteral('RESULT'), outputJson: zString() }).strict(),
    zObject({ kind: zLiteral('ERROR'), code: pureJsonFailureSchema }).strict(),
  ]),
}).strict();
export type QuickJsResponse = z.infer<typeof quickJsResponseSchema>;

export function pureJsonCallLimits(purpose: PureComputationPurpose) {
  return purpose === 'GUARD'
    ? {
        inputBytes: applicabilityGuardLimits.envelopeBytes,
        outputBytes: applicabilityGuardLimits.outputBytes,
        codeBytes: CAPABILITY_GUARD_BYTES,
        ipcBytes: applicabilityGuardLimits.ipcBytes,
      }
    : pureJsonLimits;
}
export function quickJsInputDigest(purpose: PureComputationPurpose, inputJson: string): string {
  return createHash('sha256').update(purpose).update('\0').update(inputJson).digest('hex');
}
/** Iterative validation of parsed JSON; the guard adds one envelope level, not deeper business values. */
function validJsonValue(value: unknown): boolean {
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
export function validPureJsonInput(inputJson: string, purpose: PureComputationPurpose = 'COMPUTE'): boolean {
  if (Buffer.byteLength(inputJson) > pureJsonCallLimits(purpose).inputBytes) return false;
  let value: unknown;
  try {
    value = JSON.parse(inputJson);
  } catch {
    return false;
  }
  if (purpose === 'COMPUTE') return validJsonValue(value);
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 3 ||
    !('input' in value) ||
    !('observations' in value) ||
    !('context' in value)
  )
    return false;
  return (
    ApplicabilityGuardContextSchema.safeParse(value.context).success &&
    validJsonValue(value.input) &&
    validJsonValue(value.observations) &&
    Buffer.byteLength(JSON.stringify(value.input)) <= applicabilityGuardLimits.inputBytes &&
    Buffer.byteLength(JSON.stringify(value.observations)) <= applicabilityGuardLimits.observationsBytes &&
    Buffer.byteLength(JSON.stringify(value.context)) <= applicabilityGuardLimits.contextBytes
  );
}
export function validPureJsonOutput(outputJson: string, purpose: PureComputationPurpose): boolean {
  if (Buffer.byteLength(outputJson) > pureJsonCallLimits(purpose).outputBytes) return false;
  if (purpose === 'COMPUTE') return validPureJsonInput(outputJson);
  try {
    return ApplicabilityGuardVerdictSchema.safeParse(JSON.parse(outputJson)).success;
  } catch {
    return false;
  }
}
