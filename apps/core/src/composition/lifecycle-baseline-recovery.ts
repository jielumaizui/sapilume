import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ActivePairSchema, type CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { InstallLayout } from './install-layout.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { LEGACY_ADOPTION_FENCE_FILENAME } from './legacy-adoption-fence.js';

const invalid = (detail: string): Error => new Error(`LIFECYCLE_BASELINE_RECOVERY_INVALID: ${detail}`);

export interface BaselineRetirementFacts {
  readonly identityPath: string;
  readonly identityBytes: Buffer;
  readonly inventoryPath: string;
  readonly inventoryBytes: Buffer;
  readonly fencePath: string;
  readonly fenceBytes: string;
}

/** Reads only immutable facts needed to finish an already-attested retirement. */
export function readBaselineRetirementFacts(layout: InstallLayout, payload: CurrentInstallationLifecyclePayload): BaselineRetirementFacts {
  const operation = payload.coordinatorPayload.currentOperation;
  if (
    operation?.kind !== 'BASELINE_ADOPT' ||
    operation.phasePayload.operationArtifact === null ||
    payload.launcherControl.installationState.mode !== 'ACTIVE'
  ) {
    throw invalid('retirement has no complete baseline operation');
  }
  const descriptor = operation.phasePayload.operationArtifact;
  const facts = readLifecycleOperationFacts({
    descriptor,
    operationId: operation.operationId,
    kind: 'BASELINE_ADOPT',
    operationsRoot: payload.coordinatorPayload.roots.operationsRoot,
  });
  const targetPair = ActivePairSchema.parse(facts['targetPair']);
  if (canonicalJsonScj1(targetPair, invalid) !== canonicalJsonScj1(payload.launcherControl.installationState.activePair, invalid)) {
    throw invalid('artifact target pair differs from the active store pair');
  }
  const actions = readLifecycleActionPlan({
    descriptor,
    operationId: operation.operationId,
    kind: 'BASELINE_ADOPT',
    operationsRoot: payload.coordinatorPayload.roots.operationsRoot,
    planRef: facts['rollbackActionsRef'],
  });
  const deletedIdentity = (path: string): Buffer => {
    const matches = actions.filter(({ ownerKind, actionKind, objectRef }) => ownerKind === 'IDENTITY' && actionKind === 'DELETE' && objectRef === path);
    if (matches.length !== 1 || matches[0]!.before === null) throw invalid(`identity action for ${path} is absent`);
    return Buffer.from(matches[0]!.before);
  };
  const legacyRoot = realpathSync.native(layout.dataDir);
  const identityPath = join(legacyRoot, 'installation.identity.json');
  const inventoryPath = join(legacyRoot, 'external-change-inventory.json');
  const fencePath = join(legacyRoot, LEGACY_ADOPTION_FENCE_FILENAME);
  const fence = actions.filter(({ ownerKind, actionKind, objectRef }) => ownerKind === 'IDENTITY' && actionKind === 'CREATE' && objectRef === fencePath);
  if (fence.length !== 1 || fence[0]!.after === null || Buffer.from(fence[0]!.after).toString('utf8') !== canonicalJsonScj1(facts['fence'], invalid)) {
    throw invalid('fence action differs from the baseline facts');
  }
  return Object.freeze({
    identityPath,
    identityBytes: deletedIdentity(identityPath),
    inventoryPath,
    inventoryBytes: deletedIdentity(inventoryPath),
    fencePath,
    fenceBytes: Buffer.from(fence[0]!.after).toString('utf8'),
  });
}
