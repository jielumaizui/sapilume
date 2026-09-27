import type { UserControl } from '../modules/user-control/user-control.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactEligibleDataUseGrant } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { EvolutionGuidanceModelResolver } from '../modules/evolution/evolution-guidance-port.js';
import { GuidanceJsonProposalAdapter } from '../adapters/evolution-guidance/guidance-json-proposal.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';
import type { ModelTransport } from '../adapters/remote-model/remote-model-transport.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';

export function createEvolutionGuidanceResolver(
  userControl: UserControl,
  dataLifecycle: DataLifecycle,
  credentials: SecureCredentialStore,
  transport?: ModelTransport,
): EvolutionGuidanceModelResolver {
  return async () => {
    const profile = userControl.listCognitionModelProfiles().find((item) => item.role === 'LLM' && item.state === 'active');
    if (profile === undefined || profile.limits.kind !== 'LLM') return null;
    const limits = profile.limits;
    const destinationFingerprint = modelDestinationFingerprint(profile.destination);
    const grant = exactEligibleDataUseGrant(
      dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: userControl.getState().userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: profile.profileId,
          profileGeneration: profile.generation,
          modelRole: 'LLM',
          modelPurpose: 'EVOLUTION_PROPOSAL',
          destinationFingerprint,
        }),
      }),
    );
    if (grant === null) return null;
    const secret = profile.credentialRef === null ? null : await credentials.read(modelProfileCredentialService('LLM'), profile.credentialRef);
    if (profile.credentialRef !== null && secret === null) return null;
    const stillCurrent = () => {
      const current = userControl.listCognitionModelProfiles().find((item) => item.profileId === profile.profileId);
      return (
        current?.state === 'active' &&
        current.generation === profile.generation &&
        current.credentialFingerprint === profile.credentialFingerprint &&
        current.credentialRef === profile.credentialRef &&
        current.endpointUrl === profile.endpointUrl &&
        current.modelId === profile.modelId &&
        current.adapterKind === profile.adapterKind &&
        current.capabilityFingerprint === profile.capabilityFingerprint &&
        modelDestinationFingerprint(current.destination) === destinationFingerprint &&
        current.limits.kind === 'LLM' &&
        current.limits.inputBudgetTokens === limits.inputBudgetTokens &&
        current.limits.outputBudgetTokens === limits.outputBudgetTokens &&
        current.limits.timeoutMs === limits.timeoutMs &&
        current.limits.structuredOutput === limits.structuredOutput
      );
    };
    if (!stillCurrent()) return null;
    return {
      adapter: new GuidanceJsonProposalAdapter({
        adapterKind: profile.adapterKind,
        structuredOutput: limits.structuredOutput,
        endpointUrl: profile.endpointUrl,
        destination: profile.destination,
        credentialSecret: secret,
        modelId: profile.modelId,
        inputBudgetTokens: limits.inputBudgetTokens,
        outputBudgetTokens: limits.outputBudgetTokens,
        ...(transport === undefined ? {} : { transport }),
      }),
      profileId: profile.profileId,
      profileGeneration: profile.generation,
      destinationFingerprint,
      permissionId: grant.permissionId,
      permissionGeneration: grant.generation,
      timeoutMs: limits.timeoutMs,
      stillCurrent,
    };
  };
}
