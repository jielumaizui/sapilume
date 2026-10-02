import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { GuidanceJsonProposalAdapter } from '../adapters/evolution-guidance/guidance-json-proposal.js';
import type { ModelTransport } from '../adapters/remote-model/remote-model-transport.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, modelInputPermissionsCurrent } from '../modules/data-lifecycle/model-input-permission.js';
import type { EvolutionGuidanceModelResolver } from '../modules/evolution/evolution-guidance-port.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';

export function createEvolutionGuidanceResolver(
  userControl: UserControl,
  dataLifecycle: DataLifecycle,
  credentials: SecureCredentialStore,
  transport?: ModelTransport,
  sourceAllowed?: (sourceId: string) => boolean,
): EvolutionGuidanceModelResolver {
  return async (sourceIds) => {
    const profile = userControl.listCognitionModelProfiles().find((item) => item.role === 'LLM' && item.state === 'active');
    if (profile === undefined || profile.limits.kind !== 'LLM') return null;
    const limits = profile.limits;
    const destinationFingerprint = modelDestinationFingerprint(profile.destination);
    const permissions = freezeModelInputPermissions(
      dataLifecycle,
      userControl.getState().userId,
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'LLM',
        modelPurpose: 'EVOLUTION_PROPOSAL',
        destinationFingerprint,
      }),
      sourceIds,
    );
    if (permissions === null || sourceIds.some((sourceId) => sourceAllowed?.(sourceId) === false)) return null;
    const grant = permissions[0]!;
    const secret = profile.credentialRef === null ? null : await credentials.read(modelProfileCredentialService('LLM'), profile.credentialRef);
    if (profile.credentialRef !== null && secret === null) return null;
    const stillCurrent = () => {
      const current = userControl.listCognitionModelProfiles().find((item) => item.profileId === profile.profileId);
      return (
        current?.state === 'active' &&
        modelInputPermissionsCurrent(dataLifecycle, userControl.getState().userId, permissions) &&
        sourceIds.every((sourceId) => sourceAllowed?.(sourceId) !== false) &&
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
      permissionGeneration: grant.permissionGeneration,
      inputPermissions: permissions,
      timeoutMs: limits.timeoutMs,
      stillCurrent,
    };
  };
}
