import type { z } from 'zod';
import { enum as zEnum, literal as zLiteral, number as zNumber, object as zObject, string as zString } from 'zod';

export const CAPABILITY_APPLICABILITY_GUARD_CONTRACT = 'CAPABILITY_APPLICABILITY_GUARD_V1';
export const CAPABILITY_GUARD_BYTES = 32 * 1024;
export const applicabilityGuardLimits = Object.freeze({
  inputBytes: 1024 * 1024,
  observationsBytes: 1024 * 1024,
  contextBytes: 4 * 1024,
  envelopeBytes: 2 * 1024 * 1024 + 4 * 1024,
  outputBytes: 4 * 1024,
  ipcBytes: 6 * 1024 * 1024,
});
const digest = zString().regex(/^[a-f0-9]{64}$/u);
export const ApplicabilityGuardContextSchema = zObject({
  contract: zLiteral(CAPABILITY_APPLICABILITY_GUARD_CONTRACT),
  revisionDigest: digest,
  currentCutDigest: digest,
  invocationOffset: zNumber().int().min(0).max(144),
  phase: zEnum(['INITIAL', 'CONTINUATION']),
}).strict();
export const ApplicabilityGuardVerdictSchema = zObject({
  verdict: zEnum(['APPLICABLE', 'NOT_APPLICABLE', 'UNKNOWN']),
  reasonCode: zString().regex(/^[A-Z0-9_]{1,64}$/u),
}).strict();
export type ApplicabilityGuardVerdict = z.infer<typeof ApplicabilityGuardVerdictSchema>;
