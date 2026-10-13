import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { ProblemAnalysisJsonAdapter } from '../adapters/remote-model/problem-analysis-json-adapter.js';
import type { ActionModelAccess, ActionModelSnapshot } from '../modules/action/problem-analysis-model.js';
import { PROBLEM_ANALYSIS_PROMPT_VERSION } from '../modules/action/problem-analysis-model.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, modelInputPermissionsCurrent } from '../modules/data-lifecycle/model-input-permission.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';
import type { CoreStackDeps } from './core-stack-contract.js';

export function buildActionModelResolver(input: {
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly allowActive: (profileId: string, generation: number) => boolean;
  readonly sourceAllowed: (sourceId: string) => boolean;
}) {
  const snapshot = (): ActionModelSnapshot | null => {
    const profile = input.userControl.listCognitionModelProfiles().find((p) => p.role === 'LLM' && p.state === 'active');
    if (
      profile === undefined ||
      profile.limits.kind !== 'LLM' ||
      profile.capabilityFingerprint === null ||
      !input.allowActive(profile.profileId, profile.generation)
    )
      return null;
    return {
      profileId: profile.profileId,
      profileGeneration: profile.generation,
      destinationFingerprint: modelDestinationFingerprint(profile.destination),
      capabilityFingerprint: profile.capabilityFingerprint,
      modelId: profile.modelId,
      promptVersion: PROBLEM_ANALYSIS_PROMPT_VERSION,
    };
  };
  const resolve = async (expected: ActionModelSnapshot | null, sourceIds: readonly string[]): Promise<ActionModelAccess> => {
    if (expected === null) throw new Error('PROBLEM_ANALYSIS_PROFILE_REQUIRED');
    const current = snapshot();
    if (canonicalJsonScj1(current) !== canonicalJsonScj1(expected)) throw new Error('PROBLEM_ANALYSIS_PROFILE_CHANGED');
    const profile = input.userControl.listCognitionModelProfiles().find((p) => p.profileId === expected.profileId)!;
    if (profile.limits.kind !== 'LLM') throw new Error('PROBLEM_ANALYSIS_PROFILE_CHANGED');
    const scope = exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: profile.profileId,
      profileGeneration: profile.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: expected.destinationFingerprint,
    });
    const userId = input.userControl.getState().userId;
    const permissions = freezeModelInputPermissions(input.dataLifecycle, userId, scope, sourceIds);
    if (permissions === null || !sourceIds.every(input.sourceAllowed)) throw new Error('PROBLEM_ANALYSIS_PERMISSION_REQUIRED');
    const grant = permissions[0]!;
    const credentialSecret = profile.credentialRef === null ? null : await input.credentials.read(modelProfileCredentialService('LLM'), profile.credentialRef);
    if (profile.credentialRef !== null && credentialSecret === null) throw new Error('PROBLEM_ANALYSIS_CREDENTIAL_UNAVAILABLE');
    const isCurrent = () => {
      const latest = snapshot();
      return (
        canonicalJsonScj1(latest) === canonicalJsonScj1(expected) &&
        sourceIds.every(input.sourceAllowed) &&
        modelInputPermissionsCurrent(input.dataLifecycle, userId, permissions)
      );
    };
    if (!isCurrent()) throw new Error('PROBLEM_ANALYSIS_ACCESS_CHANGED');
    return {
      adapter: new ProblemAnalysisJsonAdapter({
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
      permissionGeneration: grant.permissionGeneration,
      inputPermissions: permissions,
      timeoutMs: profile.limits.timeoutMs,
      isCurrent,
    };
  };
  return { snapshot, resolve };
}
