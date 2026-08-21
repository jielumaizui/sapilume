import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { materializeArtifactRoot, type ArtifactMaterializerFile } from './artifact-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import type { InstallLayout } from './install-layout.js';

const MAX_MANAGED_BYTES = 128 * 1024 ** 3;
const invalid = (detail: string): Error => new Error(`LEGACY_MANAGED_OUTPUT_INVALID: ${detail}`);

export interface LegacyManagedOutputInventory {
  readonly schema: 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1';
  readonly files: readonly Readonly<{ path: string; bytes: number; sha256: string; modeClass: 'REGULAR_0644' }>[];
}

/** Copies only authenticated backups and bounded human-readable export trees into E's managed root. */
export async function materializeLegacyManagedOutputs(input: {
  readonly layout: InstallLayout;
  readonly legacyRoot: string;
  readonly verifyBackup: (path: string, bytes: number, sha256: string) => Promise<void>;
  readonly platform: 'darwin' | 'win32';
}): Promise<{
  readonly inventory: LegacyManagedOutputInventory;
  readonly inventoryBytes: Buffer;
  readonly inventoryDigest: string;
}> {
  const files: ArtifactMaterializerFile[] = [];
  const addTree = (leaf: 'backups' | 'exports'): void => {
    const root = join(input.legacyRoot, leaf);
    if (!existsSync(root)) return;
    const discovered = walkArtifactFilesV1({ root, invalid, maximumTotalBytes: MAX_MANAGED_BYTES });
    for (const file of discovered) {
      if (leaf === 'backups' && (file.path.includes('/') || !file.path.endsWith('.sapbk'))) {
        throw invalid(`backup entry ${file.path} is not one top-level .sapbk file`);
      }
      if (leaf === 'exports' && !file.path.includes('/')) throw invalid(`export entry ${file.path} has no export-tree owner`);
      files.push({
        ...file,
        modeClass: 'REGULAR_0644',
        path: `${leaf}/${file.path}`,
        sourcePath: join(root, ...file.path.split('/')),
      });
    }
  };
  addTree('backups');
  addTree('exports');
  files.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_MANAGED_BYTES) throw invalid('combined managed outputs exceed 128 GiB');
  for (const file of files) {
    if (file.path.startsWith('backups/')) await input.verifyBackup(file.sourcePath, file.bytes, file.sha256);
  }
  const inventory: LegacyManagedOutputInventory = Object.freeze({
    schema: 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1',
    files: Object.freeze(files.map(({ sourcePath: _sourcePath, ...file }) => Object.freeze({ ...file, modeClass: 'REGULAR_0644' as const }))),
  });
  const materialized = materializeArtifactRoot({
    parentRoot: input.layout.installationRoot,
    destinationLeaf: 'managed',
    files,
    inventorySchema: inventory.schema,
    inventoryFields: {},
    maximumTotalBytes: MAX_MANAGED_BYTES,
    allowEmpty: true,
    acceptExisting: true,
    platform: input.platform,
    prepareStaging: (root) => {
      secureNativeFiles.ensureOwnerOnlyDirectory(join(root, 'backups'));
      secureNativeFiles.ensureOwnerOnlyDirectory(join(root, 'exports'));
    },
  });
  const inventoryBytes = Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8');
  return Object.freeze({ inventory, inventoryBytes, inventoryDigest: materialized.inventoryDigest });
}
