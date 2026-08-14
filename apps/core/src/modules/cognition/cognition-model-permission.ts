import type { DataEligibility } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import {
  COGNITION_INTERPRETATION_MODEL_PURPOSE,
  type CognitionPermissionSnapshot,
} from './cognition-contract.js';
import type { CognitionModelResolution } from './cognition-persistence-contract.js';

/** Pure encoding of the exact DataLifecycle question for one LLM resolution. */
export function cognitionModelPermissionScope(model: CognitionModelResolution) {
  return exactDataUseScope({
    processingLocation: 'REMOTE',
    provider: model.profileId,
    profileGeneration: model.profileGeneration,
    modelRole: 'LLM',
    modelPurpose: COGNITION_INTERPRETATION_MODEL_PURPOSE,
    destinationFingerprint: model.destinationFingerprint,
  });
}

/** Freezes one unambiguous matching grant; zero or multiple matches fail closed. */
export function freezeCognitionModelPermission(
  model: CognitionModelResolution,
  eligibility: DataEligibility,
): CognitionPermissionSnapshot | null {
  const grant = eligibility.eligible && eligibility.matchedGrants.length === 1
    ? (eligibility.matchedGrants[0] ?? null)
    : null;
  if (grant === null) return null;
  return {
    contractVersion: 2,
    permissionId: grant.permissionId,
    permissionGeneration: grant.generation,
    permissionScope: grant.scope,
    modelRole: 'LLM',
    modelPurpose: COGNITION_INTERPRETATION_MODEL_PURPOSE,
    providerId: model.profileId,
    profileGeneration: model.profileGeneration,
    processingLocation: 'REMOTE',
    destinationFingerprint: model.destinationFingerprint,
    capabilityFingerprint: model.capabilityFingerprint,
  };
}
