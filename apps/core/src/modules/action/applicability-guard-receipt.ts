import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { ApplicabilityGuardVerdictSchema, CAPABILITY_APPLICABILITY_GUARD_CONTRACT } from './applicability-guard-contract.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ApplicabilityGuardKeySchema = z
  .object({
    executionId: z.string().uuid(),
    rootRevisionDigest: digest,
    revisionDigest: digest,
    guardDigest: digest,
    inputCutDigest: digest,
    currentCutDigest: digest,
    selectorVersion: z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/u),
    runtimeVersion: z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/u),
    runtimeFingerprint: digest,
    guardContractVersion: z.literal(CAPABILITY_APPLICABILITY_GUARD_CONTRACT),
    guardEnvelopeDigest: digest,
    actualMethodInputDigest: digest,
    invocationOffset: z.number().int().min(0).max(144),
  })
  .strict();
export type ApplicabilityGuardKey = z.infer<typeof ApplicabilityGuardKeySchema>;
export const ApplicabilityGuardCheckSchema = ApplicabilityGuardKeySchema.extend({ key: digest })
  .strict()
  .refine(({ key, ...fields }) => key === guardContextDigest(fields), 'guard key does not match its frozen fields');
export type ApplicabilityGuardCheck = z.infer<typeof ApplicabilityGuardCheckSchema>;
/** Read-only current-version diagnostic projection; never an admission or execution authority. */
export interface ApplicabilityGuardFact {
  readonly executionId: string;
  readonly rootCandidateRevisionDigest: string;
  readonly currentCutDigest: string;
  readonly scopeRevisionDigest: string;
  readonly key: string;
  readonly verdict: z.infer<typeof ApplicabilityGuardVerdictSchema>['verdict'];
}
export function guardContextDigest(fields: ApplicabilityGuardKey): string {
  return createHash('sha256').update(canonicalJsonScj1(fields)).digest('hex');
}
const ScopeSchema = z
  .object({
    check: ApplicabilityGuardCheckSchema,
    attempts: z.number().int().min(0).max(2),
    result: ApplicabilityGuardVerdictSchema.nullable(),
    busyStartedAt: integer.nullable(),
    busyCount: z.number().int().min(0).max(100),
  })
  .strict();
const DailySchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u), knownMs: integer, unknown: z.boolean() }).strict();
const ReceiptSchema = z.object({ scopes: z.array(ScopeSchema).max(2), days: z.array(DailySchema).max(8), bodyStarted: z.boolean() }).strict();
export type ApplicabilityGuardScope = z.infer<typeof ScopeSchema>;
export type ApplicabilityGuardReceipt = z.infer<typeof ReceiptSchema>;

/** One step executes at most twice around observation/child return, with two scopes and two attempts: eight charges/days. */
export function decodeGuardReceipt(json: string | null): ApplicabilityGuardReceipt {
  if (json === null) return { scopes: [], days: [], bodyStarted: false };
  if (Buffer.byteLength(json) > 4096) throw new Error('ACTION_GUARD_RECEIPT_INVALID');
  const parsed = ReceiptSchema.safeParse(JSON.parse(json));
  if (
    !parsed.success ||
    new Set(parsed.data.scopes.map((scope) => scope.check.invocationOffset)).size !== parsed.data.scopes.length ||
    new Set(parsed.data.days.map((day) => day.day)).size !== parsed.data.days.length
  )
    throw new Error('ACTION_GUARD_RECEIPT_INVALID');
  return parsed.data;
}
export function encodeGuardReceipt(receipt: ApplicabilityGuardReceipt): string {
  const json = canonicalJsonScj1(receipt);
  decodeGuardReceipt(json);
  return json;
}
export function recordGuardDay(receipt: ApplicabilityGuardReceipt, day: string, elapsedMs: number | null): void {
  const found = receipt.days.find((item) => item.day === day);
  if (elapsedMs === 0) return;
  const entry = found ?? { day, knownMs: 0, unknown: false };
  if (found === undefined) receipt.days.push(entry);
  if (elapsedMs === null) entry.unknown = true;
  else entry.knownMs += Math.ceil(elapsedMs);
}

export type ComputationReservationPhase =
  | { readonly phase: 'BODY' }
  | {
      readonly phase: 'GUARD';
      readonly check: ApplicabilityGuardCheck;
      readonly expectedGeneration: number;
      readonly token: string;
    };
export type GuardReservation = Readonly<{ phase: 'GUARD'; generation: number; contextDigest: string; token: string; reservedMs: number }>;
export type ComputationReservation = Readonly<{ phase: 'BODY'; reservedMs: number }> | GuardReservation;
export type GuardSettlement = GuardReservation &
  Readonly<{
    result: z.infer<typeof ApplicabilityGuardVerdictSchema> | null;
    busy: boolean;
    nowMs: number;
  }>;
