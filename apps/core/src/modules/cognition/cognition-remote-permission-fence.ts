import { CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';

/** Rechecks the exact profile and grant immediately before egress or an owner write. */
export async function cognitionRemotePermissionStillValid(
  dependencies: CognitionDependencies,
  admission: CognitionAdmissionPolicy,
  operation: CognitionOperationRecord,
): Promise<boolean> {
  const snapshot = operation.permissionSnapshot;
  if (snapshot === null || !('contractVersion' in snapshot)) throw new CognitionStateCorrupt();
  const [model, eligibility] = await Promise.all([
    dependencies.modelResolver(snapshot),
    dependencies.dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      userId: dependencies.userId(),
      scope: snapshot.permissionScope,
    }),
  ]);
  const grant = exactEligibleDataUseGrant(eligibility);
  if (model !== null && grant?.permissionId === snapshot.permissionId && grant.generation === snapshot.permissionGeneration) return true;
  if (operation.claimToken !== null) {
    admission.terminate(operation, operation.claimToken, {
      state: 'failed',
      finalResult: 'FAILED',
      detailCode: model === null ? 'MODEL_PROFILE_SNAPSHOT_STALE' : 'MODEL_PERMISSION_SNAPSHOT_STALE',
    });
  }
  return false;
}
