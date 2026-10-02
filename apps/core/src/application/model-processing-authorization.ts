import { ModelProfileGenerationConflict, ModelProfileStateInvalid } from './model-profiles.js';
import type { DataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { modelPurposesForProfileRole } from '../modules/user-control/model-purpose-catalog.js';
import { ModelProfileUnknown } from '../modules/user-control/user-control.js';
import type { CognitionModelProfile } from '../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';

/** Both permission entry points validate against the same current native profile. */
export function assertModelProcessingProfile(profiles: readonly CognitionModelProfile[], scope: DataUseScope): void {
  const { processingLocation, provider, profileGeneration, modelRole, modelPurpose, destinationFingerprint } = scope;
  if (
    processingLocation.mode !== 'EXACT' ||
    provider.mode !== 'EXACT' ||
    profileGeneration.mode !== 'EXACT' ||
    modelRole.mode !== 'EXACT' ||
    modelPurpose.mode !== 'EXACT' ||
    destinationFingerprint.mode !== 'EXACT'
  )
    throw new Error('model processing grant lost its exact remote scope');
  const profile = profiles.find((candidate) => candidate.profileId === provider.value);
  if (profile === undefined) throw new ModelProfileUnknown(provider.value);
  if (profile.capabilityFingerprint === null || (profile.state !== 'active' && profile.state !== 'verified'))
    throw new ModelProfileStateInvalid('model processing grants require a verified or active profile');
  if (
    profile.generation !== profileGeneration.value ||
    profile.role !== modelRole.value ||
    !modelPurposesForProfileRole(profile.role).some((purpose) => purpose === modelPurpose.value) ||
    modelDestinationFingerprint(profile.destination) !== destinationFingerprint.value
  )
    throw new ModelProfileGenerationConflict(profile.profileId);
}
