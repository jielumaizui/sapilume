import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { highestAvailableMigrationVersion, runMigrations } from '../adapters/sqlite/migrations.js';
import { removeOwnedArtifactTree } from './artifact-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { directoryIdentity, ownerOnlyDirectoryIdentity, publishOwnerOnlyDirectory, rootIdentityV1, type DirectoryIdentity } from './fs-target-discipline.js';
import { verifyLegacySnapshotEntry, type LegacySnapshotEntry } from './legacy-installation-snapshot.js';

const invalid = (detail: string): Error => new Error(`LEGACY_DATA_GENERATION_INVALID: ${detail}`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** Online-backs up and validates the one legacy SQLite payload before the store owns its binding intent. */
export async function materializeLegacyDataGeneration(input: {
  readonly generationsRoot: string;
  readonly legacyDatabase: LegacySnapshotEntry;
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly migrationsDir: string;
  readonly platform: 'darwin' | 'win32';
}) {
  if (!UUID.test(input.dataGenerationId) || input.activePairBindingId.length < 1) throw invalid('binding identities are invalid');
  verifyLegacySnapshotEntry(input.legacyDatabase);
  const dataParentPath = join(input.generationsRoot, 'data');
  secureNativeFiles.ensureOwnerOnlyDirectory(dataParentPath);
  const parent = directoryIdentity(dataParentPath, invalid);
  const destinationPath = join(parent.path, input.dataGenerationId);
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino))) {
    const existing = ownerOnlyDirectoryIdentity(destinationPath, invalid);
    const files = walkArtifactFilesV1({ root: existing.path, invalid });
    if (files.length !== 1 || files[0]?.path !== 'sapilume.db' || files[0].modeClass !== 'REGULAR_0644') {
      throw invalid('existing data generation has a foreign file denominator');
    }
    const database = openDatabase(join(existing.path, 'sapilume.db'), 5_000);
    try {
      if (database.pragmaValue<string>('quick_check') !== 'ok' || database.all('PRAGMA foreign_key_check').length !== 0) {
        throw invalid('existing data generation integrity checks failed');
      }
      const installation = new SqliteInstallationRepository(database).get();
      const unbound = installation?.dataGenerationId === null && installation.activePairBindingId === null;
      const bound = installation?.dataGenerationId === input.dataGenerationId && installation.activePairBindingId === input.activePairBindingId;
      if (
        installation === null ||
        installation.installationId !== input.installationId ||
        installation.controlCenterPort !== input.controlCenterPort ||
        (!unbound && !bound)
      ) {
        throw invalid('existing data generation binding differs');
      }
    } finally {
      database.close();
    }
    return Object.freeze({
      dataDir: existing.path,
      dataDirIdentity: rootIdentityV1(existing.path, invalid, input.platform),
      schemaFamily: 'sapilume-global-v1',
      schemaVersion: highestAvailableMigrationVersion(input.migrationsDir),
      restoreEpoch: 0,
    });
  }
  const stagedNative = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), `staging-${input.dataGenerationId}`);
  const staging: DirectoryIdentity = { path: stagedNative.path, dev: stagedNative.dev, ino: stagedNative.ino };
  let published = false;
  try {
    const databasePath = join(staging.path, 'sapilume.db');
    const source = openDatabase(input.legacyDatabase.path, 5_000);
    try {
      await source.backup(databasePath);
    } catch (error) {
      if (process.platform === 'win32' && existsSync(databasePath)) sealWindowsOwnerOnlyPath(databasePath, false);
      throw error;
    } finally {
      source.close();
    }
    // SQLite created the destination itself. Adopt it before any later check
    // can fail so owner-only cleanup never masks that original failure.
    if (process.platform === 'win32') sealWindowsOwnerOnlyPath(databasePath, false);
    verifyLegacySnapshotEntry(input.legacyDatabase);
    const target = openDatabase(databasePath, 5_000);
    try {
      runMigrations(target, input.migrationsDir);
      if (target.pragmaValue<string>('quick_check') !== 'ok' || target.all('PRAGMA foreign_key_check').length !== 0)
        throw invalid('copied database integrity checks failed');
      const installation = new SqliteInstallationRepository(target).get();
      if (installation === null || installation.installationId !== input.installationId || installation.controlCenterPort !== input.controlCenterPort)
        throw invalid('copied database installation identity differs');
      target.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      target.close();
    }
    if (process.platform !== 'win32') chmodSync(databasePath, 0o600);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (existsSync(`${databasePath}${suffix}`)) throw invalid(`copied database retained ${suffix}`);
    }
    const publishedRoot = publishOwnerOnlyDirectory({ staging, destinationPath, parent, invalid });
    published = true;
    const reopened = openDatabase(join(publishedRoot.path, 'sapilume.db'), 5_000);
    try {
      const installation = new SqliteInstallationRepository(reopened).get();
      if (
        installation === null ||
        installation.installationId !== input.installationId ||
        installation.controlCenterPort !== input.controlCenterPort ||
        installation.dataGenerationId !== null ||
        installation.activePairBindingId !== null
      ) {
        throw invalid('published database is not the exact unbound legacy projection');
      }
    } finally {
      reopened.close();
    }
    return Object.freeze({
      dataDir: publishedRoot.path,
      dataDirIdentity: rootIdentityV1(publishedRoot.path, invalid, input.platform),
      schemaFamily: 'sapilume-global-v1',
      schemaVersion: highestAvailableMigrationVersion(input.migrationsDir),
      restoreEpoch: 0,
    });
  } finally {
    if (!published) removeOwnedArtifactTree(staging, parent);
  }
}

/** Performs E's only legacy DB binding mutation after STORE_PREPARED is durable. */
export function bindLegacyDataGeneration(input: {
  readonly dataDir: string;
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
}): void {
  const database = openDatabase(join(input.dataDir, 'sapilume.db'), 5_000);
  try {
    const owner = new SqliteInstallationRepository(database);
    owner.bindActivePair(input);
    owner.assertActivePairBinding(input);
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    database.close();
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(join(input.dataDir, `sapilume.db${suffix}`))) throw invalid(`bound database retained ${suffix}`);
  }
}
