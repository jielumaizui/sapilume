import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import { CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';

/** Rechecks the exact profile and grant immediately before egress or an owner write. */
export async function cognitionRemotePermissionValid(
  dependencies: Pick<CognitionDependencies, 'modelResolver' | 'dataLifecycle' | 'userId' | 'modelInputSourceAllowed' | 'repository' | 'sourceEvidence'>,
  operation: CognitionOperationRecord,
): Promise<{
  readonly valid: boolean;
  readonly modelMissing: boolean;
}> {
  const snapshot = operation.permissionSnapshot;
  if (snapshot === null || !('contractVersion' in snapshot)) throw new CognitionStateCorrupt();
  const model = await dependencies.modelResolver(snapshot);
  const eligibility = dependencies.dataLifecycle.checkEligibility({
    useKind: 'MODEL_PROCESSING',
    userId: dependencies.userId(),
    scope: snapshot.permissionScope,
  });
  const grant = exactEligibleDataUseGrant(eligibility);
  const sourceIds = [...operation.targetSpanRefs, ...operation.contextSpanRefs].map((ref) => ref.sourceId);
  const basis = operation.modelPreparation?.candidateRevisionIds.flatMap((id) => dependencies.repository.listRevisionBasisRefs(id)) ?? [];
  if (basis.length > 0) {
    const spans = dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'AUTOMATIC_COVERAGE',
      evidenceSpanIds: basis.map((ref) => ref.evidenceSpanId),
    }).spans;
    if (new Set(spans.map((span) => span.evidenceSpanId)).size !== new Set(basis.map((ref) => ref.evidenceSpanId)).size)
      return { valid: false, modelMissing: model === null };
    sourceIds.push(...spans.map((span) => span.sourceId));
  }
  return {
    valid:
      model !== null &&
      sourceIds.every((sourceId) => dependencies.modelInputSourceAllowed?.(sourceId) !== false) &&
      grant?.permissionId === snapshot.permissionId &&
      grant.generation === snapshot.permissionGeneration &&
      (snapshot.contractVersion !== 3 ||
        (snapshot.inputPermissions !== undefined &&
          sourceIds.every((sourceId) =>
            snapshot.inputPermissions!.some(
              (permission) => permission.permissionScope.source.mode === 'EXACT' && permission.permissionScope.source.value === sourceId,
            ),
          ) &&
          modelInputPermissionsCurrent(dependencies.dataLifecycle, dependencies.userId(), snapshot.inputPermissions))),
    modelMissing: model === null,
  };
}

export async function cognitionRemotePermissionStillValid(
  dependencies: CognitionDependencies,
  admission: CognitionAdmissionPolicy,
  operation: CognitionOperationRecord,
): Promise<boolean> {
  const status = await cognitionRemotePermissionValid(dependencies, operation);
  if (status.valid) return true;
  if (operation.claimToken !== null) {
    admission.terminate(operation, operation.claimToken, {
      state: 'failed',
      finalResult: 'FAILED',
      detailCode: status.modelMissing ? 'MODEL_PROFILE_SNAPSHOT_STALE' : 'MODEL_PERMISSION_SNAPSHOT_STALE',
    });
  }
  return false;
}
