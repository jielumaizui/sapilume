import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { InstallLayout } from './install-layout.js';
import type { LifecycleExternalEffect } from './lifecycle-external-effects.js';
import type { LegacyInstallationSnapshot } from './legacy-installation-snapshot.js';
import type { LegacyManagedOutputInventory } from './legacy-managed-output-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { buildLifecycleActionPlan, lifecycleStateBytes } from './lifecycle-action-plan.js';
import { lifecycleArtifactEntry, lifecycleArtifactEntryRef, scj1Bytes } from './lifecycle-artifact-entry.js';
import { publishLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import type { RootIdentityV1 } from './fs-target-discipline.js';
import { LEGACY_ADOPTION_FENCE_FILENAME } from './legacy-adoption-fence.js';

const invalid = (detail: string): Error => new Error(`LIFECYCLE_BASELINE_ARTIFACT_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

export interface LegacyAdoptionFence {
  readonly schema: 'LEGACY_ADOPTION_FENCE_V1';
  readonly operationId: string;
  readonly adoptionDigest: string;
  readonly controlRootIdentity: RootIdentityV1;
  readonly createdAtMs: number;
}

/** Freezes every baseline before/after fact in E's one operation artifact. */
export function publishBaselineOperationArtifact(input: {
  readonly layout: InstallLayout;
  readonly operationId: string;
  readonly snapshot: LegacyInstallationSnapshot;
  readonly legacyIdentityBytes: Buffer;
  readonly legacyInventoryBytes: Buffer;
  readonly oldServiceDefinition: Buffer;
  readonly newServiceDefinition: Buffer;
  readonly oldCredentialRefs: readonly { readonly service: string; readonly account: string }[];
  readonly oldExternalEffects: readonly LifecycleExternalEffect[];
  readonly newExternalEffects: readonly LifecycleExternalEffect[];
  readonly targetPair: ActivePair;
  readonly managedInventory: LegacyManagedOutputInventory;
  readonly externalAssetInventoryBytes: Buffer;
  readonly newExternalAssets: NonNullable<InstallationLifecyclePayload['coordinatorPayload']['externalAssets']>;
  readonly executableInventoryBytes: Uint8Array;
  readonly runtimeInventoryBytes: Uint8Array;
  readonly fence: LegacyAdoptionFence;
}) {
  const launcherBytes = Buffer.from(readUtf8RegularFileNoFollow(input.layout.stableLauncherPath, 192 * 1024).content, 'utf8');
  if (input.layout.stableLauncherPath === input.targetPair.executableRoot) throw invalid('stable launcher aliases the target executable root');
  const legacyIdentity = lifecycleArtifactEntry('legacy-installation-identity.bin', 'LIFECYCLE_ACTION_STATE_BYTES_V1', input.legacyIdentityBytes);
  const oldService = lifecycleArtifactEntry('old-service-definition.bin', 'LIFECYCLE_ACTION_STATE_BYTES_V1', input.oldServiceDefinition);
  const managed = lifecycleArtifactEntry('legacy-managed-output-inventory.scj1', 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1', scj1(input.managedInventory));
  const externalAssets = lifecycleArtifactEntry('external-asset-inventory.scj1', 'EXTERNAL_ASSET_INVENTORY_V1', input.externalAssetInventoryBytes);
  const executable = lifecycleArtifactEntry('executable-inventory.scj1', 'SAPILUME_EXECUTABLE_GENERATION_V1', input.executableInventoryBytes);
  const runtime = lifecycleArtifactEntry('runtime-inventory.scj1', 'SAPILUME_RUNTIME_INVENTORY_V1', input.runtimeInventoryBytes);
  const legacyAssetRoot = join(input.snapshot.root, 'codex-marketplace');
  const oldExternalAssets = existsSync(legacyAssetRoot)
    ? (() => {
        const files = walkArtifactFilesV1({ root: legacyAssetRoot, invalid });
        return {
          root: legacyAssetRoot,
          files,
          inventoryDigest: createHash('sha256').update(scj1(files)).digest('hex'),
        };
      })()
    : null;
  const rollback = buildLifecycleActionPlan('rollback-actions.scj1', [
    {
      ownerKind: 'SERVICE',
      actionKind: 'REPLACE',
      objectRef: input.layout.coreServiceId,
      before: lifecycleStateBytes(input.oldServiceDefinition),
      after: lifecycleStateBytes(input.newServiceDefinition),
    },
    {
      ownerKind: 'IDENTITY',
      actionKind: 'DELETE',
      objectRef: join(input.snapshot.root, 'installation.identity.json'),
      before: lifecycleStateBytes(input.legacyIdentityBytes),
    },
    {
      ownerKind: 'IDENTITY',
      actionKind: 'DELETE',
      objectRef: join(input.snapshot.root, 'external-change-inventory.json'),
      before: lifecycleStateBytes(input.legacyInventoryBytes),
    },
    ...input.oldExternalEffects.map((effect) => ({
      ownerKind: 'EXTERNAL_EFFECT' as const,
      actionKind: 'UNREGISTER' as const,
      objectRef: effect.objectRef,
      before: lifecycleStateBytes(scj1(effect)),
    })),
    ...input.newExternalEffects.map((effect) => ({
      ownerKind: 'EXTERNAL_EFFECT' as const,
      actionKind: 'REGISTER' as const,
      objectRef: effect.objectRef,
      after: lifecycleStateBytes(scj1(effect)),
    })),
    {
      ownerKind: 'EXTERNAL_ASSET',
      actionKind: 'CREATE',
      objectRef: input.newExternalAssets.root,
      after: lifecycleStateBytes(scj1(input.newExternalAssets)),
    },
    {
      ownerKind: 'DATA',
      actionKind: 'CREATE',
      objectRef: input.targetPair.dataDir,
      after: lifecycleStateBytes(
        scj1({
          rootIdentity: input.targetPair.dataDirIdentity,
          dataGenerationId: input.targetPair.dataGenerationId,
          activePairBindingId: input.targetPair.activePairBindingId,
        }),
      ),
    },
    {
      ownerKind: 'EXECUTABLE',
      actionKind: 'CREATE',
      objectRef: input.targetPair.executableRoot,
      after: lifecycleStateBytes(input.executableInventoryBytes),
    },
    {
      ownerKind: 'EXECUTABLE',
      actionKind: 'CREATE',
      objectRef:
        input.targetPair.executableRoot === input.layout.stableRuntimeRoot
          ? `${input.layout.stableRuntimeRoot}#stable-runtime`
          : input.layout.stableRuntimeRoot,
      after: lifecycleStateBytes(input.runtimeInventoryBytes),
    },
    {
      ownerKind: 'EXECUTABLE',
      actionKind: 'CREATE',
      objectRef: input.layout.stableLauncherPath,
      after: lifecycleStateBytes(launcherBytes),
    },
    {
      ownerKind: 'MANAGED_OUTPUT',
      actionKind: 'CREATE',
      objectRef: input.layout.managedOutputRoot,
      after: lifecycleStateBytes(scj1(input.managedInventory)),
    },
    {
      ownerKind: 'IDENTITY',
      actionKind: 'CREATE',
      objectRef: join(input.snapshot.root, LEGACY_ADOPTION_FENCE_FILENAME),
      after: lifecycleStateBytes(scj1(input.fence)),
    },
  ]);
  const facts = lifecycleArtifactEntry(
    'facts.scj1',
    'BASELINE_ADOPT_FACTS_V1',
    scj1({
      schema: 'BASELINE_ADOPT_FACTS_V1',
      operationId: input.operationId,
      legacyDataRootIdentity: input.snapshot.rootIdentity,
      legacyDatabaseSha256: input.snapshot.database.sha256,
      legacyInstallationIdentityRef: lifecycleArtifactEntryRef(legacyIdentity),
      oldServiceDefinitionRef: lifecycleArtifactEntryRef(oldService),
      oldCredentialRefs: input.oldCredentialRefs,
      oldExternalAssets,
      oldExternalEffects: input.oldExternalEffects,
      targetPair: input.targetPair,
      managedInventoryRef: lifecycleArtifactEntryRef(managed),
      externalAssetInventoryRef: lifecycleArtifactEntryRef(externalAssets),
      fence: input.fence,
      rollbackActionsRef: lifecycleArtifactEntryRef(rollback.plan),
    }),
  );
  return publishLifecycleOperationArtifact({
    operationId: input.operationId,
    kind: 'BASELINE_ADOPT',
    operationsRoot: join(input.layout.controlRoot, 'operations'),
    entries: [facts, legacyIdentity, oldService, managed, externalAssets, executable, runtime, rollback.plan, ...rollback.states],
    platform: input.targetPair.platform,
  });
}

export function readExternalAssetInventoryBytes(layout: InstallLayout): Buffer {
  return readFileSync(layout.externalAssetsInventoryPath);
}
