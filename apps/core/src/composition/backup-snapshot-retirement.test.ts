import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase, SqliteDatabase } from '../adapters/sqlite/database.js';
import * as integrity from '../adapters/sqlite/database-integrity.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { baselineDatabasePhysicalFiles, createBackup, createAuthenticatedRollbackBackup } from './backup-restore.js';
import { baselineDatabasePlatformPolicy } from './database-platform-policy.js';
import { BackupFileRetirementFailed } from './database-switch-contract.js';
import { defaultMigrationsDir } from './paths.js';

const directories: string[] = [];
const openDatabases: SqliteDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const database of openDatabases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-snapshot-retirement-'));
  directories.push(directory);
  return directory;
}
function seededDatabase(dataDir: string, installationId: string) {
  const db = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
  openDatabases.push(db);
  runMigrations(db, defaultMigrationsDir);
  db.run('INSERT INTO app_installations VALUES (?,43119,1,NULL,NULL)', installationId);
  db.run("INSERT INTO uc_users VALUES ('user-1','en','done',1,1)");
  return { db };
}
function deps(dataDir: string, credentials: InMemorySecureCredentialStore) {
  return {
    dataDir,
    dbPath: join(dataDir, 'sapilume.db'),
    credentials,
    migrationsDir: defaultMigrationsDir,
    sqliteBusyTimeoutMs: 1_000,
    physicalFiles: baselineDatabasePhysicalFiles,
  };
}

it.each(['create', 'rollback'] as const)('retains a real %s snapshot handle after validation and close both fail', async (kind) => {
  const dataDir = temporaryDirectory();
  const destination = join(temporaryDirectory(), 'failed.sapbk');
  const source = seededDatabase(dataDir, 'source-installation');
  const closeFailure = new Error('SNAPSHOT_CLOSE_FAILED');
  let snapshot: SqliteDatabase | undefined;
  let snapshotPath: string | undefined;
  const policy = {
    ...baselineDatabasePlatformPolicy,
    openDatabase: (...args: Parameters<typeof openDatabase>) => {
      snapshotPath = args[0];
      snapshot = openDatabase(...args);
      openDatabases.push(snapshot);
      vi.spyOn(snapshot, 'close').mockImplementation(() => {
        throw closeFailure;
      });
      return snapshot;
    },
  };
  const cleanup = vi.fn(baselineDatabasePhysicalFiles.cleanupDatabaseFileSet);
  const physicalFiles = { ...baselineDatabasePhysicalFiles, cleanupDatabaseFileSet: cleanup };
  const operation =
    kind === 'create'
      ? createBackup(
          { ...deps(dataDir, new InMemorySecureCredentialStore()), installationId: 'different-installation', databasePolicy: policy, physicalFiles },
          source.db,
          destination,
        )
      : createAuthenticatedRollbackBackup({
          liveDatabase: source.db,
          snapshotSecurity: { finalizeClosedSnapshot() {} },
          physicalFiles,
          databasePolicy: policy,
          scratchRoot: dataDir,
          snapshotLeaf: '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db',
          archivePath: destination,
          key: Buffer.alloc(32, 0x61),
          installationId: 'different-installation',
          createdAtMs: 10,
        });
  const failure = await operation.catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(BackupFileRetirementFailed);
  expect(failure).toMatchObject({ database: snapshot, databasePath: snapshotPath, databaseFileRollbackSafe: false });
  expect((failure as AggregateError).errors).toEqual([
    expect.objectContaining({ message: expect.stringContaining('installation identity does not match') }),
    closeFailure,
  ]);
  expect(snapshot?.isOpen).toBe(true);
  expect(existsSync(snapshotPath!)).toBe(true);
  expect(existsSync(destination)).toBe(false);
  expect(cleanup).not.toHaveBeenCalled();
});

it.each(['create', 'rollback'] as const)('preserves a real %s snapshot until its integrity reader closes', async (kind) => {
  const dataDir = temporaryDirectory();
  const destination = join(temporaryDirectory(), 'failed.sapbk');
  const source = seededDatabase(dataDir, 'source-installation');
  let settle!: () => void;
  let reader: integrity.DatabaseIntegrityChildUnreapedError | undefined;
  vi.spyOn(integrity, 'databaseFileIntegrityOk').mockImplementationOnce(async (path) => {
    reader = new integrity.DatabaseIntegrityChildUnreapedError(
      path,
      7336,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    throw reader;
  });
  const operation =
    kind === 'create'
      ? createBackup({ ...deps(dataDir, new InMemorySecureCredentialStore()), installationId: 'source-installation' }, source.db, destination)
      : createAuthenticatedRollbackBackup({
          liveDatabase: source.db,
          snapshotSecurity: { finalizeClosedSnapshot() {} },
          physicalFiles: baselineDatabasePhysicalFiles,
          databasePolicy: baselineDatabasePlatformPolicy,
          scratchRoot: dataDir,
          snapshotLeaf: '.sapilume-package-snapshot-03c22714-745a-4bbd-92aa-6ca0af814a58.db',
          archivePath: destination,
          key: Buffer.alloc(32, 0x61),
          installationId: 'source-installation',
          createdAtMs: 10,
        });
  await expect(operation).rejects.toBeInstanceOf(integrity.DatabaseIntegrityChildUnreapedError);
  expect(reader).toBeDefined();
  if (reader === undefined) throw new Error('expected reader');
  const original = readFileSync(reader.databasePath);
  expect(existsSync(destination)).toBe(false);
  settle();
  await reader.settlement;
  expect(readFileSync(reader.databasePath).equals(original)).toBe(true);
});
