import type { CognitionReadinessSnapshot } from '../modules/cognition/cognition-readiness-contract.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { currentCognitionModelIdentity } from './cognition-model-resolver.js';
import { freezeModelInputPermissions } from '../modules/data-lifecycle/model-input-permission.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { autonomyModelSelected } from '../modules/user-control/autonomy-envelope.js';

/** Metadata-only readiness: actual credentials and every egress fence remain with the model worker. */
export function cognitionReadinessProvider(
  userControl: UserControl,
  dataLifecycle: DataLifecycle,
  settings: EvolutionConfiguration,
): () => CognitionReadinessSnapshot | null {
  return () => {
    const policy = settings.autonomy.readEffective();
    const identity = currentCognitionModelIdentity(userControl.listCognitionModelProfiles());
    if (
      !policy.canLearn ||
      identity === null ||
      (policy.envelope !== null && !autonomyModelSelected(policy.envelope, identity.profileId, identity.profileGeneration, 'COGNITION_INTERPRETATION'))
    )
      return null;
    const permissionScope = exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: identity.profileId,
      profileGeneration: identity.profileGeneration,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      destinationFingerprint: identity.destinationFingerprint,
    });
    const userId = userControl.getState().userId;
    const sourceScope = policy.envelope?.sourceScope ?? null;
    const inputPermissions =
      sourceScope?.kind === 'SOURCE_SET'
        ? sourceScope.sourceIds.flatMap((sourceId) => freezeModelInputPermissions(dataLifecycle, userId, permissionScope, [sourceId]) ?? [])
        : (freezeModelInputPermissions(dataLifecycle, userId, permissionScope, []) ?? []);
    const first = inputPermissions[0];
    if (first === undefined) return null;
    return {
      ...identity,
      ...first,
      inputPermissions: [...inputPermissions],
      sourceScope,
      agentRegistrationIds: userControl
        .listAgentConnections()
        .filter(
          (agent) => agent.preference === 'enabled' && (policy.envelope === null || policy.envelope.agentRegistrationIds.includes(agent.agentRegistrationId)),
        )
        .map((agent) => agent.agentRegistrationId),
    };
  };
}
