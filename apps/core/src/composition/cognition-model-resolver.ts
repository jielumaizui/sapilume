import type { CognitionDependencies } from '../modules/cognition/cognition-dependencies.js';
import type { CognitionModelPort } from '../modules/cognition/cognition-model-port.js';
import type { CognitionModelProfile } from '../modules/user-control/user-control-contract.js';
import type { LlmStructuredOutputMode, ModelAdapterKind, ModelDestinationPolicy } from '../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';

export interface CognitionModelAdapterInput {
  readonly adapterKind?: ModelAdapterKind | undefined;
  readonly structuredOutput?: LlmStructuredOutputMode | undefined;
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly credentialSecret: string | null;
  readonly destination: ModelDestinationPolicy;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
}

export interface CognitionPreviewProfileRef {
  readonly profileId: string;
  readonly generation: number;
}

interface CognitionModelResolverDependencies {
  readonly profiles: () => readonly CognitionModelProfile[];
  readonly readCredential: (credentialRef: string) => Promise<string | null>;
  readonly adapterFor: (input: CognitionModelAdapterInput) => CognitionModelPort;
  readonly allowActive?: ((profileId: string, generation: number) => boolean) | undefined;
}

export function currentCognitionModelIdentity(profiles: readonly CognitionModelProfile[]) {
  const profile = profiles.find((candidate) => candidate.role === 'LLM' && candidate.state === 'active');
  return profile?.capabilityFingerprint === null || profile === undefined || profile.limits.kind !== 'LLM'
    ? null
    : {
        profileId: profile.profileId,
        profileGeneration: profile.generation,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
        capabilityFingerprint: profile.capabilityFingerprint,
      };
}

/**
 * Builds the single production resolver used by Cognition. A null snapshot
 * selects the active LLM only long enough to freeze a new operation. Once a
 * snapshot exists, every field must match that exact still-active profile;
 * the resolver never substitutes a later active profile.
 */
export function createCognitionModelResolver(dependencies: CognitionModelResolverDependencies): CognitionDependencies['modelResolver'] {
  return async (snapshot) => {
    if (snapshot !== null && !('contractVersion' in snapshot)) return null;
    const profile = dependencies
      .profiles()
      .find(
        (candidate) =>
          candidate.role === 'LLM' &&
          candidate.state === 'active' &&
          (snapshot === null ||
            (candidate.profileId === snapshot.providerId &&
              candidate.generation === snapshot.profileGeneration &&
              modelDestinationFingerprint(candidate.destination) === snapshot.destinationFingerprint &&
              candidate.capabilityFingerprint === snapshot.capabilityFingerprint)),
      );
    return profile === undefined || dependencies.allowActive?.(profile.profileId, profile.generation) === false
      ? null
      : resolveProfile(dependencies, profile, ['active']);
  };
}

/** EV can resolve one verified/active snapshot; it never changes the production active selection. */
export function createCognitionModelPreviewResolver(dependencies: CognitionModelResolverDependencies) {
  return async (ref: CognitionPreviewProfileRef) => {
    const profile = dependencies
      .profiles()
      .find(
        (candidate) =>
          candidate.role === 'LLM' &&
          candidate.profileId === ref.profileId &&
          candidate.generation === ref.generation &&
          (candidate.state === 'verified' || candidate.state === 'active'),
      );
    return profile === undefined ? null : resolveProfile(dependencies, profile, ['verified', 'active']);
  };
}

async function resolveProfile(
  dependencies: CognitionModelResolverDependencies,
  profile: CognitionModelProfile,
  allowedStates: readonly CognitionModelProfile['state'][],
): ReturnType<CognitionDependencies['modelResolver']> {
  if (profile.capabilityFingerprint === null || profile.limits.kind !== 'LLM') return null;
  const credentialSecret = profile.credentialRef === null ? null : await dependencies.readCredential(profile.credentialRef);
  if (profile.credentialRef !== null && credentialSecret === null) return null;
  const current = dependencies.profiles().find((candidate) => candidate.profileId === profile.profileId);
  if (
    current === undefined ||
    current.role !== 'LLM' ||
    !allowedStates.includes(current.state) ||
    current.generation !== profile.generation ||
    current.credentialRef !== profile.credentialRef ||
    current.credentialFingerprint !== profile.credentialFingerprint ||
    current.adapterKind !== profile.adapterKind ||
    current.endpointUrl !== profile.endpointUrl ||
    current.modelId !== profile.modelId ||
    current.capabilityFingerprint !== profile.capabilityFingerprint ||
    modelDestinationFingerprint(current.destination) !== modelDestinationFingerprint(profile.destination) ||
    current.limits.kind !== 'LLM' ||
    current.limits.inputBudgetTokens !== profile.limits.inputBudgetTokens ||
    current.limits.outputBudgetTokens !== profile.limits.outputBudgetTokens ||
    current.limits.timeoutMs !== profile.limits.timeoutMs ||
    current.limits.structuredOutput !== profile.limits.structuredOutput
  )
    return null;

  return {
    adapter: dependencies.adapterFor({
      adapterKind: profile.adapterKind,
      structuredOutput: profile.limits.structuredOutput,
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      credentialSecret,
      destination: profile.destination,
      inputBudgetTokens: profile.limits.inputBudgetTokens,
      outputBudgetTokens: profile.limits.outputBudgetTokens,
    }),
    profileId: profile.profileId,
    profileGeneration: profile.generation,
    destinationFingerprint: modelDestinationFingerprint(profile.destination),
    capabilityFingerprint: profile.capabilityFingerprint,
    timeoutMs: profile.limits.timeoutMs,
  };
}
