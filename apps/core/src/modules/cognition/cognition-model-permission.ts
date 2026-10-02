import { exactEligibleDataUseGrant, type DataEligibility } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import {
  COGNITION_CONSOLIDATION_MODEL_PURPOSE,
  COGNITION_INTERPRETATION_MODEL_PURPOSE,
  type CognitionModelPurpose,
  type CognitionPermissionSnapshot,
} from './cognition-contract.js';
import type { CognitionModelResolution } from './cognition-persistence-contract.js';

/** Pure encoding of the exact DataLifecycle question for one LLM resolution. */
export function cognitionModelPermissionScope(
  model: CognitionModelResolution,
  modelPurpose: CognitionModelPurpose | 'JUDGMENT_REVIEW' | 'REVIEW_QUESTION' | 'EXTERNAL_EVIDENCE_RELEVANCE' = COGNITION_INTERPRETATION_MODEL_PURPOSE,
) {
  return exactDataUseScope({
    processingLocation: 'REMOTE',
    provider: model.profileId,
    profileGeneration: model.profileGeneration,
    modelRole: 'LLM',
    modelPurpose,
    destinationFingerprint: model.destinationFingerprint,
  });
}

/** Freezes one unambiguous matching grant; zero or multiple matches fail closed. */
export function freezeCognitionModelPermission(
  model: CognitionModelResolution,
  eligibility: DataEligibility,
  modelPurpose: CognitionModelPurpose = COGNITION_INTERPRETATION_MODEL_PURPOSE,
): CognitionPermissionSnapshot | null {
  const grant = exactEligibleDataUseGrant(eligibility);
  if (grant === null) return null;
  return {
    contractVersion: 2,
    permissionId: grant.permissionId,
    permissionGeneration: grant.generation,
    permissionScope: grant.scope,
    modelRole: 'LLM',
    modelPurpose,
    providerId: model.profileId,
    profileGeneration: model.profileGeneration,
    processingLocation: 'REMOTE',
    destinationFingerprint: model.destinationFingerprint,
    capabilityFingerprint: model.capabilityFingerprint,
  };
}

export function cognitionModelPurposeFor(operationKind: 'INTERPRETATION' | 'CONSOLIDATION'): CognitionModelPurpose {
  return operationKind === 'CONSOLIDATION' ? COGNITION_CONSOLIDATION_MODEL_PURPOSE : COGNITION_INTERPRETATION_MODEL_PURPOSE;
}
