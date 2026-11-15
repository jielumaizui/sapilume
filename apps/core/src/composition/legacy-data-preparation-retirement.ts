import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { type DirectoryIdentity, ownerOnlyDirectoryIdentity, rootIdentityV1, verifyRootIdentityV1 } from './fs-target-discipline.js';
import type { LegacyDataPreparation, LegacyDataPreparationPort } from './legacy-data-preparation-contract.js';

const invalid = (detail: string): Error => new Error(`LEGACY_DATA_GENERATION_INVALID: ${detail}`);
const SQLITE_FILES = new Set(['sapilume.db', 'sapilume.db-wal', 'sapilume.db-shm', 'sapilume.db-journal']);

/** Only the fixed stage-to-generation rename may carry a PREPARING root's ownership. */
export function preparingDataRoot(input: {
  readonly parent: DirectoryIdentity;
  readonly dataGenerationId: string;
  readonly intent: LegacyDataPreparation;
  readonly published: boolean;
}): DirectoryIdentity {
  const { parent, dataGenerationId, intent } = input;
  const stagePath = join(parent.path, `staging-${dataGenerationId}`);
  const path = input.published ? join(parent.path, dataGenerationId) : stagePath;
  if (input.published && intent.publishedIdentity !== undefined) {
    return ownerOnlyDirectoryIdentity(path, invalid, intent.publishedIdentity);
  }
  if (intent.stageIdentity === null) throw invalid('materialization root has no durable ownership');
  if (!input.published) return ownerOnlyDirectoryIdentity(path, invalid, intent.stageIdentity);
  const stagePathHash = createHash('sha256')
    .update(join(realpathSync.native(parent.path), `staging-${dataGenerationId}`), 'utf8')
    .digest('hex');
  const live = ownerOnlyDirectoryIdentity(path, invalid);
  const published = rootIdentityV1(live.path, invalid, intent.parentIdentity.platform);
  if (
    intent.stageIdentity.canonicalPathSha256 !== stagePathHash ||
    intent.stageIdentity.inodeDecimal !== published.inodeDecimal ||
    intent.stageIdentity.platform !== published.platform ||
    (published.platform !== 'darwin' && intent.stageIdentity.deviceIdDecimal !== published.deviceIdDecimal)
  ) {
    throw invalid('published preparation is not the exact renamed stage');
  }
  return live;
}

function census(root: DirectoryIdentity, emptyOnly: boolean) {
  const entries = secureNativeFiles.ownerOnlyDirectoryEntries(root.path, 5);
  if ((emptyOnly && entries.length !== 0) || entries.length > 4 || entries.some((name) => !SQLITE_FILES.has(name))) {
    throw invalid('unowned or foreign preparation members remain');
  }
  const files = entries.map((name) => secureNativeFiles.describeOwnerOnlyRegularFile(join(root.path, name), true));
  return { root, files };
}

function removeCensus(parent: DirectoryIdentity, item: ReturnType<typeof census>): void {
  for (const file of item.files) {
    const root = ownerOnlyDirectoryIdentity(item.root.path, invalid);
    if (BigInt(root.dev) !== BigInt(item.root.dev) || BigInt(root.ino) !== BigInt(item.root.ino)) throw invalid('preparation root changed during retirement');
    secureNativeFiles.removeOwnerOnlyRegularFile(file.path, BigInt(file.dev), BigInt(file.ino), file.size, file.mtimeNs, file.changeNs);
  }
  secureNativeFiles.syncDirectory(item.root.path);
  secureNativeFiles.removeOwnerOnlyDirectory(item.root.path, BigInt(item.root.dev), BigInt(item.root.ino), BigInt(parent.dev), BigInt(parent.ino));
  secureNativeFiles.syncDirectory(parent.path);
}

/** No content adoption: a historical or create-before-CAS stage must still be empty. */
export function removeEmptyLegacyStage(parent: DirectoryIdentity, dataGenerationId: string): void {
  const path = join(parent.path, `staging-${dataGenerationId}`);
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(path, BigInt(parent.dev), BigInt(parent.ino))) return;
  removeCensus(parent, census(ownerOnlyDirectoryIdentity(path, invalid), true));
}

/** Retires only unadopted outputs after DISCARD is durable; a pair-owned destination never enters here. */
export function retireLegacyDataPreparation(input: {
  readonly legacyRoot: string;
  readonly generationsRoot: string;
  readonly dataGenerationId: string;
  readonly preparation: LegacyDataPreparationPort;
}): void {
  const state = input.preparation.read();
  const intent = state.intent;
  if (intent === null) return;
  if (state.adoptedRoot !== null) throw invalid('materialization retirement has an adopted pair');
  const discarded: LegacyDataPreparation = { ...intent, disposition: 'DISCARD' };
  if (intent.disposition !== 'DISCARD') input.preparation.replace(intent, discarded);
  if (intent.writer !== null) throw invalid('materialization retirement has an unsettled writer');
  verifyRootIdentityV1(input.legacyRoot, intent.sourceRootIdentity, invalid, intent.sourceRootIdentity.platform);
  const parent = ownerOnlyDirectoryIdentity(join(input.generationsRoot, 'data'), invalid, intent.parentIdentity);
  const stagePath = join(parent.path, `staging-${input.dataGenerationId}`);
  const destinationPath = join(parent.path, input.dataGenerationId);
  const stageAbsent = secureNativeFiles.ownerOnlyLeafIsAbsent(stagePath, BigInt(parent.dev), BigInt(parent.ino));
  const destinationAbsent = secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino));
  // Establish the entire bounded deletion denominator before removing its first member.
  const staged = stageAbsent
    ? null
    : census(
        intent.stageIdentity === null
          ? ownerOnlyDirectoryIdentity(stagePath, invalid)
          : preparingDataRoot({ parent, dataGenerationId: input.dataGenerationId, intent, published: false }),
        intent.stageIdentity === null,
      );
  const published = destinationAbsent
    ? null
    : census(
        preparingDataRoot({
          parent,
          dataGenerationId: input.dataGenerationId,
          intent,
          published: true,
        }),
        false,
      );
  if (staged !== null) removeCensus(parent, staged);
  if (published !== null) removeCensus(parent, published);
  if (
    !secureNativeFiles.ownerOnlyLeafIsAbsent(stagePath, BigInt(parent.dev), BigInt(parent.ino)) ||
    !secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino))
  ) {
    throw invalid('retired preparation outputs reappeared');
  }
  input.preparation.replace(discarded, null);
}

/** Rebuilds a partial, proven stage without replacing the frozen source intent. */
export function retirePartialLegacyStage(parent: DirectoryIdentity, dataGenerationId: string, preparation: LegacyDataPreparationPort): void {
  const { intent, adoptedRoot } = preparation.read();
  if (intent === null || adoptedRoot !== null || intent.disposition !== 'BUILD' || intent.writer !== null)
    throw invalid('partial stage is not ready to retire');
  const path = join(parent.path, `staging-${dataGenerationId}`);
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(path, BigInt(parent.dev), BigInt(parent.ino))) {
    if (intent.stageIdentity === null) removeEmptyLegacyStage(parent, dataGenerationId);
    else removeCensus(parent, census(preparingDataRoot({ parent, dataGenerationId, intent, published: false }), false));
  }
  if (intent.stageIdentity !== null) preparation.replace(intent, { ...intent, stageIdentity: null });
}
