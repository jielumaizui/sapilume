import { join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow, sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openDatabase } from './database-platform-policy.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { highestAvailableMigrationVersion, runMigrations } from '../adapters/sqlite/migrations.js';
import {
  type RootIdentityV1,
  directoryIdentity,
  ownerOnlyDirectoryIdentity,
  regularFileIdentity,
  reserveOwnerOnlyRegularFile,
  rootIdentityV1,
} from './fs-target-discipline.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

const invalid = (detail: string): Error => new Error(`DATA_GENERATION_MATERIALIZATION_INVALID: ${detail}`);

export interface DataGenerationIdentityInput {
  readonly generationsRoot: string;
  readonly expectedParent?: RootIdentityV1 | undefined;
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly platform: 'darwin' | 'win32';
}

/** The sole producer for a durable, identity-owned data generation root. */
export function prepareDataGenerationRoot(input: DataGenerationIdentityInput) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.dataGenerationId)) {
    throw invalid('data generation identity is not a canonical UUID');
  }
  const dataParentPath = join(input.generationsRoot, 'data');
  if (input.expectedParent === undefined) secureNativeFiles.ensureOwnerOnlyDirectory(dataParentPath);
  const parent =
    input.expectedParent === undefined ? directoryIdentity(dataParentPath, invalid) : ownerOnlyDirectoryIdentity(dataParentPath, invalid, input.expectedParent);
  const dataDir = join(parent.path, input.dataGenerationId);
  const ownerBytes = canonicalJsonScj1(
    {
      schema: 'DATA_GENERATION_OWNER_V1',
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
    },
    invalid,
  );
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(dataDir, BigInt(parent.dev), BigInt(parent.ino))) {
    secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), input.dataGenerationId);
    createUtf8RegularFileIfMissingOrExact(join(dataDir, 'data-generation-owner.scj1'), ownerBytes);
  } else {
    ownerOnlyDirectoryIdentity(dataDir, invalid);
    try {
      const reopened = readUtf8RegularFileNoFollow(join(dataDir, 'data-generation-owner.scj1'), 16 * 1024);
      if (reopened.content !== ownerBytes) throw invalid('existing data generation has a different durable owner');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || secureNativeFiles.ownerOnlyDirectoryEntries(dataDir, 1).length !== 0) throw error;
      createUtf8RegularFileIfMissingOrExact(join(dataDir, 'data-generation-owner.scj1'), ownerBytes);
    }
  }
  // Seal on every Windows resume as well as creation. A crash between the
  // exact write and the DACL transition must converge on retry, while the
  // native single-link check rejects a foreign hard-link substitution.
  if (process.platform === 'win32') sealWindowsOwnerOnlyPath(join(dataDir, 'data-generation-owner.scj1'), false);
  return Object.freeze({
    dataDir,
    dataDirIdentity: rootIdentityV1(dataDir, invalid, input.platform),
  });
}

/** Reserves or verifies the one owner-only SQLite leaf for a data generation. */
export function dataGenerationDatabasePath(dataDir: string): string {
  const parent = ownerOnlyDirectoryIdentity(dataDir, invalid);
  const path = join(parent.path, 'sapilume.db');
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(path, BigInt(parent.dev), BigInt(parent.ino))) {
    return reserveOwnerOnlyRegularFile({ parent, leafName: 'sapilume.db', invalid }).path;
  }
  return regularFileIdentity(path, invalid, { ownerOnly: true, requireSingleLink: true }).path;
}

/** Creates and binds one new SQLite generation before any lifecycle store can point at it. */
export function materializeDataGeneration(input: DataGenerationIdentityInput & { readonly migrationsDir: string }) {
  const root = prepareDataGenerationRoot(input);
  const { dataDir } = root;
  const databasePath = dataGenerationDatabasePath(dataDir);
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
  } catch (error) {
    productionResourceCleanupPolicy.rethrow(error, 'data generation initialization and close failed', [() => database.close()]);
  }
  database.close();
  return Object.freeze({
    ...root,
    schemaFamily: 'sapilume-global-v1',
    schemaVersion: highestAvailableMigrationVersion(input.migrationsDir),
    restoreEpoch: 0,
  });
}
