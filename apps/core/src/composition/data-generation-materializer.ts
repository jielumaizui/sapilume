import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { highestAvailableMigrationVersion, runMigrations } from '../adapters/sqlite/migrations.js';
import { directoryIdentity, ownerOnlyDirectoryIdentity, rootIdentityV1 } from './fs-target-discipline.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';

const invalid = (detail: string): Error => new Error(`DATA_GENERATION_MATERIALIZATION_INVALID: ${detail}`);

/** Creates and binds one new SQLite generation before any lifecycle store can point at it. */
export function materializeDataGeneration(input: {
  readonly generationsRoot: string;
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly migrationsDir: string;
  readonly platform: 'darwin' | 'win32';
}) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.dataGenerationId)) {
    throw invalid('data generation identity is not a canonical UUID');
  }
  const dataParentPath = join(input.generationsRoot, 'data');
  secureNativeFiles.ensureOwnerOnlyDirectory(dataParentPath);
  const parent = directoryIdentity(dataParentPath, invalid);
  const dataDir = join(parent.path, input.dataGenerationId);
  const ownerBytes = canonicalJsonScj1({
    schema: 'DATA_GENERATION_OWNER_V1',
    installationId: input.installationId,
    controlCenterPort: input.controlCenterPort,
    dataGenerationId: input.dataGenerationId,
    activePairBindingId: input.activePairBindingId,
  }, invalid);
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(dataDir, BigInt(parent.dev), BigInt(parent.ino))) {
    secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), input.dataGenerationId);
    createUtf8RegularFileIfMissingOrExact(join(dataDir, 'data-generation-owner.scj1'), ownerBytes);
  } else {
    ownerOnlyDirectoryIdentity(dataDir, invalid);
    try {
      const reopened = readUtf8RegularFileNoFollow(join(dataDir, 'data-generation-owner.scj1'), 16 * 1024);
      if (reopened.content !== ownerBytes) throw invalid('existing data generation has a different durable owner');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT'
        || secureNativeFiles.ownerOnlyDirectoryEntries(dataDir, 1).length !== 0) throw error;
      createUtf8RegularFileIfMissingOrExact(join(dataDir, 'data-generation-owner.scj1'), ownerBytes);
    }
  }
  const databasePath = join(dataDir, 'sapilume.db');
  const database = openDatabase(databasePath, 5_000);
  try {
    runMigrations(database, input.migrationsDir);
    const installations = new SqliteInstallationRepository(database);
    const existing = installations.get();
    if (existing === null) installations.create(input.controlCenterPort, input.installationId);
    else if (existing.installationId !== input.installationId || existing.controlCenterPort !== input.controlCenterPort) {
      throw invalid('existing data generation installation binding differs');
    }
    installations.bindActivePair({
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
    });
    installations.assertActivePairBinding({
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
    });
  } finally {
    database.close();
  }
  if (process.platform !== 'win32') chmodSync(databasePath, 0o600);
  return Object.freeze({
    dataDir,
    dataDirIdentity: rootIdentityV1(dataDir, invalid, input.platform),
    schemaFamily: 'sapilume-global-v1',
    schemaVersion: highestAvailableMigrationVersion(input.migrationsDir),
    restoreEpoch: 0,
  });
}
