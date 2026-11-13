import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readUtf8RegularFileNoFollow, replaceUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { materializeArtifactRoot, removeAuthorizedArtifactTree } from './artifact-materializer.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { type ArtifactFileV1, walkArtifactFilesV1 } from './artifact-tree.js';
import { attestExternalAssets } from './external-asset-inventory.js';
import { directoryIdentity, fsyncDirectory, ownerOnlyDirectoryIdentity, publishOwnerOnlyDirectory, verifyRootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { rootIdentityV1 } from './root-identity-v1.js';

type Assets = NonNullable<InstallationLifecyclePayload['coordinatorPayload']['externalAssets']>;
const invalid = (detail: string): Error => new Error(`EXTERNAL_ASSET_REFRESH_INVALID: ${detail}`);
const digest = (bytes: string): string => createHash('sha256').update(bytes, 'utf8').digest('hex');
const inventory = (files: readonly ArtifactFileV1[]): string => canonicalJsonScj1({ schema: 'EXTERNAL_ASSET_INVENTORY_V1', files }, invalid);

/** The existing REPAIR artifact owns both descriptors; the old tree is retained until verification. */
export interface ExternalAssetRefresh {
  readonly before: Assets;
  readonly after: Assets;
  readonly beforeInventory: string;
  readonly afterInventory: string;
}

function locations(layout: InstallLayout, operationId: string): { staged: string; retired: string } {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(operationId)) throw invalid('operation identity is invalid');
  return { staged: join(layout.controlRoot, `agent-assets-${operationId}-next`), retired: join(layout.controlRoot, `agent-assets-${operationId}-previous`) };
}

function filesAt(root: string): readonly ArtifactFileV1[] {
  return walkArtifactFilesV1({ root, invalid, maximumFiles: 10_000, maximumTotalBytes: 1024 ** 3 });
}

function verifyTreeAt(descriptor: Assets, expectedInventory: string, root: string): void {
  const observed = rootIdentityV1(root, invalid);
  verifyRootIdentityV1(root, { ...descriptor.rootIdentity, canonicalPathSha256: observed.canonicalPathSha256 }, invalid);
  if (
    Buffer.byteLength(expectedInventory) !== descriptor.inventoryBytes ||
    digest(expectedInventory) !== descriptor.inventoryDigest ||
    inventory(filesAt(root)) !== expectedInventory
  )
    throw invalid('asset tree differs from its journaled inventory');
}

function verifyPlan(layout: InstallLayout, plan: ExternalAssetRefresh): void {
  if (plan.before.rootIdentity.canonicalPathSha256 !== plan.after.rootIdentity.canonicalPathSha256) throw invalid('refresh changed the canonical asset root');
  for (const descriptor of [plan.before, plan.after]) {
    if (descriptor.root !== layout.externalAssetsRoot || descriptor.inventoryPath !== layout.externalAssetsInventoryPath)
      throw invalid('asset target differs from layout');
  }
  for (const [descriptor, bytes] of [
    [plan.before, plan.beforeInventory],
    [plan.after, plan.afterInventory],
  ] as const) {
    if (Buffer.byteLength(bytes) !== descriptor.inventoryBytes || digest(bytes) !== descriptor.inventoryDigest)
      throw invalid('journaled inventory digest differs');
  }
}

export function externalAssetsMatchSource(before: Assets, layout: InstallLayout, sourceRoot: string): boolean {
  return attestExternalAssets(before, layout).toString('utf8') === inventory(filesAt(sourceRoot));
}

/** Caller first attests the active executable; no checkout or unverified download is a refresh source. */
export async function prepareExternalAssetRefresh(input: {
  readonly layout: InstallLayout;
  readonly operationId: string;
  readonly before: Assets;
  readonly sourceRoot: string;
  readonly platform: 'darwin' | 'win32';
}): Promise<ExternalAssetRefresh | null> {
  const beforeInventory = attestExternalAssets(input.before, input.layout).toString('utf8');
  const sourceFiles = filesAt(input.sourceRoot);
  if (inventory(sourceFiles) === beforeInventory) return null;
  const { staged } = locations(input.layout, input.operationId);
  const materialized = await materializeArtifactRoot({
    parentRoot: input.layout.controlRoot,
    destinationLeaf: staged.slice(input.layout.controlRoot.length + 1),
    files: sourceFiles.map((file) => ({ ...file, sourcePath: join(input.sourceRoot, ...file.path.split('/')) })),
    inventorySchema: 'EXTERNAL_ASSET_INVENTORY_V1',
    inventoryFields: {},
    copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,
    platform: input.platform,
    acceptExisting: true,
    maximumTotalBytes: 1024 ** 3,
  });
  const afterInventory = inventory(materialized.files);
  return {
    before: input.before,
    after: {
      ...input.before,
      rootIdentity: { ...materialized.rootIdentity, canonicalPathSha256: input.before.rootIdentity.canonicalPathSha256 },
      inventoryBytes: Buffer.byteLength(afterInventory),
      inventoryDigest: digest(afterInventory),
    },
    beforeInventory,
    afterInventory,
  };
}

/** Each directory publication is atomic. The persisted action makes the two-publication sequence resumable. */
export function applyExternalAssetRefresh(layout: InstallLayout, operationId: string, plan: ExternalAssetRefresh): void {
  verifyPlan(layout, plan);
  const { staged, retired } = locations(layout, operationId);
  const root = layout.externalAssetsRoot;
  const parent = ownerOnlyDirectoryIdentity(layout.controlRoot, invalid);
  const stored = readUtf8RegularFileNoFollow(layout.externalAssetsInventoryPath, 64 * 1024 ** 2).content;
  if (stored !== plan.beforeInventory && stored !== plan.afterInventory) throw invalid('inventory changed outside this repair');
  if (!existsSync(retired)) {
    verifyTreeAt(plan.before, plan.beforeInventory, root);
    verifyTreeAt(plan.after, plan.afterInventory, staged);
    publishOwnerOnlyDirectory({ staging: ownerOnlyDirectoryIdentity(root, invalid), destinationPath: retired, parent, invalid });
    fsyncDirectory(layout.controlRoot);
  }
  verifyTreeAt(plan.before, plan.beforeInventory, retired);
  if (!existsSync(root)) {
    verifyTreeAt(plan.after, plan.afterInventory, staged);
    publishOwnerOnlyDirectory({ staging: ownerOnlyDirectoryIdentity(staged, invalid), destinationPath: root, parent, invalid });
    fsyncDirectory(layout.controlRoot);
  }
  verifyTreeAt(plan.after, plan.afterInventory, root);
  if (stored === plan.beforeInventory) replaceUtf8RegularFileIfExact(layout.externalAssetsInventoryPath, stored, plan.afterInventory);
  else if (stored !== plan.afterInventory) throw invalid('inventory changed outside this repair');
  fsyncDirectory(layout.controlRoot);
  attestExternalAssets(plan.after, layout);
}

/** Called only after the new asset and native-definition receipts have committed in VERIFYING. */
export function finalizeExternalAssetRefresh(layout: InstallLayout, operationId: string, plan: ExternalAssetRefresh): void {
  verifyPlan(layout, plan);
  attestExternalAssets(plan.after, layout);
  const { staged, retired } = locations(layout, operationId);
  if (existsSync(staged)) throw invalid('staging tree remained after publication');
  if (!existsSync(retired)) return;
  const observed = rootIdentityV1(retired, invalid);
  verifyRootIdentityV1(retired, { ...plan.before.rootIdentity, canonicalPathSha256: observed.canonicalPathSha256 }, invalid);
  const parsed = parseCanonicalJsonScj1(plan.beforeInventory, invalid, { maximumBytes: 16 * 1024 ** 2 }) as { files: ArtifactFileV1[] };
  removeAuthorizedArtifactTree(ownerOnlyDirectoryIdentity(retired, invalid), directoryIdentity(layout.controlRoot, invalid), parsed.files, {
    nextOrdinal: 0,
    checkpoint: () => undefined,
  });
  fsyncDirectory(layout.controlRoot);
  if (existsSync(retired)) throw invalid('retired tree remained after cleanup');
}
