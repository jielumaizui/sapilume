import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { CapabilityBuildJsonAdapter } from '../adapters/remote-model/capability-build-json-adapter.js';
import type { CapabilityBuildAccess, CapabilityBuildSnapshot } from '../modules/evolution/capability-learning-contract.js';
import { CAPABILITY_BUILD_PROMPT_VERSION } from '../modules/evolution/capability-build-model.js';
import { exactEligibleDataUseGrant, type DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';
import type { CoreStackDeps } from './core-stack-contract.js';

export function capabilityBuildSnapshot(
  userControl: UserControl,
  allowActive: (profileId: string, generation: number) => boolean,
): CapabilityBuildSnapshot | null {
  const profile = userControl.listCognitionModelProfiles().find((p) => p.role === 'LLM' && p.state === 'active');
  if (profile === undefined || profile.limits.kind !== 'LLM' || profile.capabilityFingerprint === null || !allowActive(profile.profileId, profile.generation))
    return null;
  return {
    profileId: profile.profileId,
    profileGeneration: profile.generation,
    destinationFingerprint: modelDestinationFingerprint(profile.destination),
    capabilityFingerprint: profile.capabilityFingerprint,
    modelId: profile.modelId,
    promptVersion: CAPABILITY_BUILD_PROMPT_VERSION,
  };
}

export function buildCapabilityModelResolver(input: {
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly allowActive: (profileId: string, generation: number) => boolean;
}) {
  const snapshot = () => capabilityBuildSnapshot(input.userControl, input.allowActive);
  const resolve = async (expected: CapabilityBuildSnapshot): Promise<CapabilityBuildAccess> => {
    if (canonicalJsonScj1(snapshot()) !== canonicalJsonScj1(expected)) throw new Error('CAPABILITY_BUILD_PROFILE_CHANGED');
    const profile = input.userControl.listCognitionModelProfiles().find((p) => p.profileId === expected.profileId)!;
    if (profile.limits.kind !== 'LLM') throw new Error('CAPABILITY_BUILD_PROFILE_CHANGED');
    const scope = exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: profile.profileId,
      profileGeneration: profile.generation,
      modelRole: 'LLM',
      modelPurpose: 'CAPABILITY_BUILD',
      destinationFingerprint: expected.destinationFingerprint,
    });
    const access = () =>
      exactEligibleDataUseGrant(input.dataLifecycle.checkEligibility({ useKind: 'MODEL_PROCESSING', userId: input.userControl.getState().userId, scope }));
    const grant = access();
    if (grant === null) throw new Error('CAPABILITY_BUILD_PERMISSION_REQUIRED');
    const credentialSecret = profile.credentialRef === null ? null : await input.credentials.read(modelProfileCredentialService('LLM'), profile.credentialRef);
    if (profile.credentialRef !== null && credentialSecret === null) throw new Error('CAPABILITY_BUILD_CREDENTIAL_UNAVAILABLE');
    const isCurrent = () => {
      const permitted = access();
      return (
        canonicalJsonScj1(snapshot()) === canonicalJsonScj1(expected) &&
        permitted?.permissionId === grant.permissionId &&
        permitted.generation === grant.generation
      );
    };
    if (!isCurrent()) throw new Error('CAPABILITY_BUILD_ACCESS_CHANGED');
    return {
      adapter: new CapabilityBuildJsonAdapter({
        adapterKind: profile.adapterKind,
        structuredOutput: profile.limits.structuredOutput,
        endpointUrl: profile.endpointUrl,
        modelId: profile.modelId,
        credentialSecret,
        destination: profile.destination,
        inputBudgetTokens: profile.limits.inputBudgetTokens,
        outputBudgetTokens: profile.limits.outputBudgetTokens,
        ...(input.modelTransport === undefined ? {} : { transport: input.modelTransport }),
      }),
      snapshot: expected,
      permissionId: grant.permissionId,
      permissionGeneration: grant.generation,
      timeoutMs: profile.limits.timeoutMs,
      isCurrent,
    };
  };
  return { snapshot, resolve };
}
