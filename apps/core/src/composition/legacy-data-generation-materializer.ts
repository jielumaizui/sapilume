import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { DatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { highestAvailableMigrationVersion, runMigrations } from '../adapters/sqlite/migrations.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { databasePlatformPolicyFor, openDatabase as openProductionDatabase } from './database-platform-policy.js';
import {
  createOwnerOnlyRegularFileWriter,
  ownerOnlyDirectoryIdentity,
  publishOwnerOnlyDirectory,
  rootIdentityV1,
  verifyRootIdentityV1,
} from './fs-target-discipline.js';
import type { LegacyDataPreparation, LegacyDataPreparationPort } from './legacy-data-preparation-contract.js';
import { preparingDataRoot, removeEmptyLegacyStage, retireLegacyDataPreparation, retirePartialLegacyStage } from './legacy-data-preparation-retirement.js';
import { type LegacySnapshotEntry, verifyLegacySnapshotEntry } from './legacy-installation-snapshot.js';

const invalid = (detail: string): Error => new Error(`LEGACY_DATA_GENERATION_INVALID: ${detail}`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function databaseRestoreEpoch(database: SqliteDatabase): number {
  const row = database.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1');
  if (row === undefined || !Number.isSafeInteger(row.restore_epoch) || row.restore_epoch < 0) throw invalid('database restore epoch is invalid');
  return row.restore_epoch;
}

/** The adapter closes its own backup target; the baseline scope retains the one still-open database and all three locks. */
async function withMaterializationDatabase<T>(database: SqliteDatabase, preparation: LegacyDataPreparationPort, work: () => T | Promise<T>): Promise<T> {
  let result: T | undefined;
  let failure: { error: unknown } | null = null;
  try {
    result = await work();
  } catch (error) {
    if (error instanceof DatabaseChildUnreapedError) {
      preparation.retainRetirement({ database, childSettlement: error.settlement });
      throw error;
    }
    failure = { error };
  }
  try {
    database.close();
    if (database.isOpen) throw invalid('materialization database remained open');
  } catch (error) {
    if (database.isOpen) preparation.retainRetirement({ database, childSettlement: null });
    if (failure !== null) throw new AggregateError([failure.error, error], 'legacy data materialization and database close both failed');
    throw error;
  }
  try {
    const { intent } = preparation.read();
    if (intent?.writer != null) {
      preparation.replace(intent, { ...intent, writer: null });
    }
  } catch (error) {
    if (failure !== null) throw new AggregateError([failure.error, error], 'legacy data materialization and writer settlement both failed');
    throw error;
  }
  if (failure !== null) throw failure.error;
  return result as T;
}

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
  readonly preparation: LegacyDataPreparationPort;
}) {
  if (!UUID.test(input.dataGenerationId) || input.activePairBindingId.length < 1) throw invalid('binding identities are invalid');
  input.preparation.assertTarget(input);
  const databasePolicy = databasePlatformPolicyFor(input.platform);
  verifyLegacySnapshotEntry(input.legacyDatabase);
  const legacyRoot = dirname(input.legacyDatabase.path);
  const dataParentPath = join(input.generationsRoot, 'data');
  let state = input.preparation.read();
  if (state.intent === null && state.adoptedRoot === null) secureNativeFiles.ensureOwnerOnlyDirectory(dataParentPath);
  let parent = ownerOnlyDirectoryIdentity(dataParentPath, invalid, state.intent?.parentIdentity);
  if (state.intent !== null) {
    verifyRootIdentityV1(legacyRoot, state.intent.sourceRootIdentity, invalid, input.platform);
    if (state.intent.sourceDatabase.inodeDecimal !== input.legacyDatabase.inodeDecimal) throw invalid('legacy source database identity changed');
    if (state.intent.writer !== null) throw invalid('legacy backup writer is unsettled');
    if (
      state.intent.disposition === 'DISCARD' ||
      state.intent.sourceDatabase.bytes !== input.legacyDatabase.bytes ||
      state.intent.sourceDatabase.sha256 !== input.legacyDatabase.sha256
    ) {
      retireLegacyDataPreparation({ ...input, legacyRoot });
      state = input.preparation.read();
      parent = ownerOnlyDirectoryIdentity(dataParentPath, invalid);
    }
  }
  const newIntent = (): LegacyDataPreparation => {
    if (
      input.legacyDatabase.name !== 'sapilume.db' ||
      input.legacyDatabase.type !== 'REGULAR_FILE' ||
      input.legacyDatabase.bytes === null ||
      input.legacyDatabase.sha256 === null
    )
      throw invalid('legacy source snapshot is not the database');
    return {
      schema: 'BASELINE_DATA_STAGING_V1',
      disposition: 'BUILD',
      sourceRootIdentity: rootIdentityV1(legacyRoot, invalid, input.platform),
      sourceDatabase: {
        name: 'sapilume.db',
        inodeDecimal: input.legacyDatabase.inodeDecimal,
        bytes: input.legacyDatabase.bytes,
        sha256: input.legacyDatabase.sha256,
      },
      parentIdentity: rootIdentityV1(parent.path, invalid, input.platform),
      stageIdentity: null,
      writer: null,
    };
  };
  const destinationPath = join(parent.path, input.dataGenerationId);
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino))) {
    const existing =
      state.intent !== null
        ? preparingDataRoot({ parent, dataGenerationId: input.dataGenerationId, intent: state.intent, published: true })
        : ownerOnlyDirectoryIdentity(destinationPath, invalid, state.adoptedRoot ?? undefined);
    const files = walkArtifactFilesV1({ root: existing.path, invalid });
    if (files.length !== 1 || files[0]?.path !== 'sapilume.db' || files[0].modeClass !== 'REGULAR_0644') {
      throw invalid('existing data generation has a foreign file denominator');
    }
    const existingDatabase = secureNativeFiles.describeOwnerOnlyRegularFile(join(existing.path, 'sapilume.db'), true);
    const database = databasePolicy.openDatabase(join(existing.path, 'sapilume.db'), 5_000);
    const validated = await withMaterializationDatabase(database, input.preparation, () => {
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
        (!unbound && !bound) ||
        (state.intent !== null && !unbound)
      )
        throw invalid('existing data generation binding differs');
      return { restoreEpoch: databaseRestoreEpoch(database), unbound };
    });
    // A published candidate wins; any coexisting stage must still prove its own safe retirement.
    if (state.intent === null) removeEmptyLegacyStage(parent, input.dataGenerationId);
    else {
      const stagePath = join(parent.path, `staging-${input.dataGenerationId}`);
      if (!secureNativeFiles.ownerOnlyLeafIsAbsent(stagePath, BigInt(parent.dev), BigInt(parent.ino))) {
        throw invalid('published candidate and another stage both remain');
      }
    }
    if (state.intent === null && state.adoptedRoot === null && validated.unbound) {
      // The old format proves this unadopted output's identity, not which source revision it copied.
      // Record only retirement authority; rebuild from the current source under the same operation IDs.
      const publishedIdentity = rootIdentityV1(existing.path, invalid, input.platform);
      const validatedDatabase = secureNativeFiles.describeOwnerOnlyRegularFile(join(existing.path, 'sapilume.db'), true);
      if (
        BigInt(publishedIdentity.deviceIdDecimal) !== BigInt(existing.dev) ||
        BigInt(publishedIdentity.inodeDecimal) !== BigInt(existing.ino) ||
        BigInt(validatedDatabase.dev) !== BigInt(existingDatabase.dev) ||
        BigInt(validatedDatabase.ino) !== BigInt(existingDatabase.ino)
      )
        throw invalid('historical candidate identity changed during validation');
      input.preparation.replace(null, {
        ...newIntent(),
        disposition: 'DISCARD',
        publishedIdentity,
      });
      retireLegacyDataPreparation({ ...input, legacyRoot });
      state = input.preparation.read();
    } else {
      return Object.freeze({
        dataDir: existing.path,
        dataDirIdentity: rootIdentityV1(existing.path, invalid, input.platform),
        schemaFamily: 'sapilume-global-v1',
        schemaVersion: highestAvailableMigrationVersion(input.migrationsDir),
        restoreEpoch: validated.restoreEpoch,
      });
    }
  }
  if (state.adoptedRoot !== null) throw invalid('adopted data generation is missing');
  if (state.intent === null) {
    input.preparation.replace(null, newIntent());
  }
  retirePartialLegacyStage(parent, input.dataGenerationId, input.preparation);
  const stagedNative = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), `staging-${input.dataGenerationId}`);
  const staging = { path: stagedNative.path, dev: stagedNative.dev, ino: stagedNative.ino };
  const stageIdentity = rootIdentityV1(staging.path, invalid, input.platform);
  if (BigInt(stageIdentity.deviceIdDecimal) !== BigInt(staging.dev) || BigInt(stageIdentity.inodeDecimal) !== BigInt(staging.ino)) {
    throw invalid('created stage identity changed before durable registration');
  }
  const intent = input.preparation.read().intent;
  if (intent === null || intent.stageIdentity !== null || intent.writer !== null) throw invalid('stage creation intent changed');
  input.preparation.replace(intent, { ...intent, stageIdentity });
  const databasePath = join(staging.path, 'sapilume.db');
  // Windows backup already reserves its native target. POSIX SQLite otherwise creates 0644
  // before the final chmod, leaving a legitimate crash output outside the strict cleanup profile.
  if (input.platform === 'darwin') createOwnerOnlyRegularFileWriter({ parent: staging, leafName: 'sapilume.db', invalid }).finish();
  const source = databasePolicy.openDatabase(input.legacyDatabase.path, 5_000);
  await withMaterializationDatabase(source, input.preparation, async () => {
    try {
      await source.backup(databasePath, undefined, undefined, (writer) => {
        const current = input.preparation.read().intent;
        if (writer.owner !== 'BACKUP' || current === null || current.disposition !== 'BUILD' || current.stageIdentity === null || current.writer !== null) {
          throw invalid('backup child admission is outside its exact stage');
        }
        preparingDataRoot({ parent, dataGenerationId: input.dataGenerationId, intent: current, published: false });
        input.preparation.replace(current, { ...current, writer: { ...writer, owner: 'BACKUP' } });
      });
    } catch (error) {
      if (!(error instanceof DatabaseChildUnreapedError) && input.platform === 'win32' && existsSync(databasePath)) {
        try {
          sealWindowsOwnerOnlyPath(databasePath, false);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'backup and target permission adoption both failed');
        }
      }
      throw error;
    }
  });
  if (input.platform === 'win32') sealWindowsOwnerOnlyPath(databasePath, false);
  verifyLegacySnapshotEntry(input.legacyDatabase);
  const target = databasePolicy.openDatabase(databasePath, 5_000);
  const restoreEpoch = await withMaterializationDatabase(target, input.preparation, () => {
    runMigrations(target, input.migrationsDir);
    if (target.pragmaValue<string>('quick_check') !== 'ok' || target.all('PRAGMA foreign_key_check').length !== 0)
      throw invalid('copied database integrity checks failed');
    const installation = new SqliteInstallationRepository(target).get();
    if (installation === null || installation.installationId !== input.installationId || installation.controlCenterPort !== input.controlCenterPort) {
      throw invalid('copied database installation identity differs');
    }
    const epoch = databaseRestoreEpoch(target);
    target.checkpointWriteAheadLog();
    return epoch;
  });
  if (input.platform !== 'win32') chmodSync(databasePath, 0o600);
  for (const suffix of ['-wal', '-shm', '-journal']) if (existsSync(`${databasePath}${suffix}`)) throw invalid(`copied database retained ${suffix}`);
  const publishedRoot = publishOwnerOnlyDirectory({ staging, destinationPath, parent, invalid });
  const reopened = databasePolicy.openDatabase(join(publishedRoot.path, 'sapilume.db'), 5_000);
  await withMaterializationDatabase(reopened, input.preparation, () => {
    const installation = new SqliteInstallationRepository(reopened).get();
    if (
      installation === null ||
      installation.installationId !== input.installationId ||
      installation.controlCenterPort !== input.controlCenterPort ||
      installation.dataGenerationId !== null ||
      installation.activePairBindingId !== null
    )
      throw invalid('published database is not the exact unbound legacy projection');
    if (databaseRestoreEpoch(reopened) !== restoreEpoch) throw invalid('published database restore epoch changed');
  });
  return Object.freeze({
    dataDir: publishedRoot.path,
    dataDirIdentity: rootIdentityV1(publishedRoot.path, invalid, input.platform),
    schemaFamily: 'sapilume-global-v1',
    schemaVersion: highestAvailableMigrationVersion(input.migrationsDir),
    restoreEpoch,
  });
}

/** Performs E's only legacy DB binding mutation after STORE_PREPARED is durable. */
export function bindLegacyDataGeneration(input: {
  readonly dataDir: string;
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
}): void {
  const database = openProductionDatabase(join(input.dataDir, 'sapilume.db'), 5_000);
  try {
    const owner = new SqliteInstallationRepository(database);
    owner.bindActivePair(input);
    owner.assertActivePairBinding(input);
    database.checkpointWriteAheadLog();
  } finally {
    database.close();
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(join(input.dataDir, `sapilume.db${suffix}`))) throw invalid(`bound database retained ${suffix}`);
  }
}
