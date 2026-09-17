import { COGNITION_INTERPRETATION_MAX_ROUNDS_KEY, type CognitionConfiguration } from './cognition-configuration.js';
import { CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';

export interface CognitionPolicySnapshot {
  readonly candidateId: string;
  readonly evaluationId: string;
  readonly validityGeneration: number;
  readonly payloadDigest: string;
  readonly guidanceText: string;
  readonly guidanceAssetId: string | null;
  readonly maxRetryRounds: 1 | 2 | 3 | null;
}

/** Evolution supplies approved CG policy facts; Cognition owns each frozen operation. */
export interface CognitionPolicyPort {
  snapshot(nowMs: number): CognitionPolicySnapshot | null;
  frozen(
    snapshot: Pick<CognitionPolicySnapshot, 'candidateId' | 'evaluationId' | 'validityGeneration' | 'payloadDigest'>,
    nowMs: number,
  ): CognitionPolicySnapshot | null;
  prepared(input: { readonly operationId: string; readonly policyCandidateId: string | null; readonly policyEvaluationId: string | null }): void;
}

export function freezeCognitionOperationPolicy(
  configuration: Pick<CognitionConfiguration, 'effective'>,
  policy: CognitionPolicyPort,
  nowMs: number,
  operationKind: 'INTERPRETATION' | 'CONSOLIDATION',
) {
  const userMaxRounds = configuration.effective(COGNITION_INTERPRETATION_MAX_ROUNDS_KEY);
  const active = operationKind === 'INTERPRETATION' ? policy.snapshot(nowMs) : null;
  return {
    userMaxRounds,
    effectiveMaxRounds: Math.min(userMaxRounds, active?.maxRetryRounds ?? userMaxRounds),
    policyCandidateId: active?.candidateId ?? null,
    policyEvaluationId: active?.evaluationId ?? null,
    policyValidityGeneration: active?.validityGeneration ?? null,
    policyPayloadDigest: active?.payloadDigest ?? null,
    guidanceAssetId: active?.guidanceAssetId ?? null,
  };
}

export function resolveCognitionOperationGuidance(policy: CognitionPolicyPort, operation: CognitionOperationRecord, nowMs: number): string | null {
  if (operation.policyEvaluationId === null) {
    if (
      operation.policyCandidateId !== null ||
      operation.policyValidityGeneration !== null ||
      operation.policyPayloadDigest !== null ||
      operation.guidanceAssetId !== null
    )
      throw new CognitionStateCorrupt();
    return '';
  }
  if (
    operation.policyCandidateId === null ||
    operation.policyValidityGeneration === null ||
    operation.policyPayloadDigest === null ||
    operation.userMaxRounds === null ||
    operation.effectiveMaxRounds === null
  )
    throw new CognitionStateCorrupt();
  const frozen = policy.frozen(
    {
      candidateId: operation.policyCandidateId,
      evaluationId: operation.policyEvaluationId,
      validityGeneration: operation.policyValidityGeneration,
      payloadDigest: operation.policyPayloadDigest,
    },
    nowMs,
  );
  if (
    frozen === null ||
    Math.min(operation.userMaxRounds, frozen.maxRetryRounds ?? operation.userMaxRounds) !== operation.effectiveMaxRounds ||
    frozen.guidanceAssetId !== operation.guidanceAssetId
  )
    return null;
  return frozen.guidanceText;
}
