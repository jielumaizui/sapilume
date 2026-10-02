import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { TaskQueryJsonAdapter } from '../adapters/remote-model/task-query-json-adapter.js';
import { TaskQueryInterpreter } from '../modules/context/task-query-model.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, modelInputPermissionsCurrent } from '../modules/data-lifecycle/model-input-permission.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';
import type { CoreStackDeps } from './core-stack-contract.js';

export function buildTaskQueryInterpreter(input: {
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly allowActive: (profileId: string, generation: number) => boolean;
  readonly sourceAllowed: (sourceId: string) => boolean;
}): TaskQueryInterpreter {
  return new TaskQueryInterpreter(async (sourceIds) => {
    const active = () => input.userControl.listCognitionModelProfiles().find((p) => p.role === 'LLM' && p.state === 'active');
    const profile = active();
    if (
      profile === undefined ||
      profile.limits.kind !== 'LLM' ||
      profile.capabilityFingerprint === null ||
      !input.allowActive(profile.profileId, profile.generation)
    )
      return null;
    const destinationFingerprint = modelDestinationFingerprint(profile.destination);
    const scope = exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: profile.profileId,
      profileGeneration: profile.generation,
      modelRole: 'LLM',
      modelPurpose: 'TASK_QUERY_INTERPRETATION',
      destinationFingerprint,
    });
    const permissions = freezeModelInputPermissions(input.dataLifecycle, input.userControl.getState().userId, scope, sourceIds);
    if (permissions === null) return null;
    const grant = permissions[0]!;
    const secret = profile.credentialRef === null ? null : await input.credentials.read(modelProfileCredentialService('LLM'), profile.credentialRef);
    if (profile.credentialRef !== null && secret === null) return null;
    const isCurrent = () => {
      const latest = active();
      return (
        latest?.profileId === profile.profileId &&
        latest.generation === profile.generation &&
        input.allowActive(profile.profileId, profile.generation) &&
        modelInputPermissionsCurrent(input.dataLifecycle, input.userControl.getState().userId, permissions) &&
        sourceIds.every(input.sourceAllowed)
      );
    };
    if (!isCurrent()) return null;
    return {
      adapter: new TaskQueryJsonAdapter({
        adapterKind: profile.adapterKind,
        structuredOutput: profile.limits.structuredOutput,
        endpointUrl: profile.endpointUrl,
        modelId: profile.modelId,
        credentialSecret: secret,
        destination: profile.destination,
        inputBudgetTokens: profile.limits.inputBudgetTokens,
        outputBudgetTokens: profile.limits.outputBudgetTokens,
        ...(input.modelTransport === undefined ? {} : { transport: input.modelTransport }),
      }),
      timeoutMs: profile.limits.timeoutMs,
      isCurrent,
      profile: {
        role: 'LLM' as const,
        profileId: profile.profileId,
        profileGeneration: profile.generation,
        destinationFingerprint,
        permissionId: grant.permissionId,
        permissionGeneration: grant.permissionGeneration,
        inputPermissions: permissions,
      },
    };
  });
}
