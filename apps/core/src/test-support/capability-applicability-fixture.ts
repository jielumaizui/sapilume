import { CAPABILITY_APPLICABILITY_GUARD_CONTRACT } from '../modules/action/applicability-guard-contract.js';

/** Synthetic provider source for the existing evidence-frame fixtures, never independent qualification. */
export function syntheticCapabilityGuardSource(
  sourceUtf8 = 'function transform(envelope) { return {verdict:Array.isArray(envelope.input.evidence)?"APPLICABLE":"UNKNOWN",reasonCode:"EVIDENCE_FRAME"}; }',
) {
  return {
    contract: CAPABILITY_APPLICABILITY_GUARD_CONTRACT,
    programId: 'evidence_applicability',
    sourceUtf8,
    abi: 'JSON_PURE_V1',
  } as const;
}
