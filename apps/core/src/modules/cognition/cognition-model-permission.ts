import { type DataEligibilityPort, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions } from '../data-lifecycle/model-input-permission.js';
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

/** Freezes an unambiguous existing grant for every Source actually entering this request. */
export function freezeCognitionModelPermission(
  model: CognitionModelResolution,
  lifecycle: DataEligibilityPort,
  userId: string,
  sourceIds: readonly string[],
  modelPurpose: CognitionModelPurpose = COGNITION_INTERPRETATION_MODEL_PURPOSE,
): CognitionPermissionSnapshot | null {
  const inputPermissions = freezeModelInputPermissions(lifecycle, userId, cognitionModelPermissionScope(model, modelPurpose), sourceIds);
  if (inputPermissions === null) return null;
  return {
    contractVersion: 3,
    ...inputPermissions[0]!,
    inputPermissions,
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
