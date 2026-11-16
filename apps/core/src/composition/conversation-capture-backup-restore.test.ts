import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBackupInventory } from '../adapters/sqlite/backup-restore-support.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { stableOriginKey } from '../modules/source-evidence/source-evidence-values.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { ensureBackupKey, writeBackupArchive } from './backup-archive.js';
import { baselineDatabasePhysicalFiles, stageRestoredDatabase } from './backup-restore.js';
import { productionDatabasePlatformPolicy } from './database-platform-policy.js';
import { BackupFileRetirementFailed } from './database-switch-contract.js';
import { defaultMigrationsDir } from './paths.js';

const directories: string[] = [];
const databases = new Set<SqliteDatabase>();
afterEach(() => {
  vi.restoreAllMocks();
  runAllCleanups('DS01 authenticated restore fixture cleanup failed', [
    ...[...databases].map((db) => () => {
      if (db.isOpen) db.close();
      databases.delete(db);
    }),
    ...directories.splice(0).map((dir) => () => rmSync(dir, { recursive: true, force: true })),
  ]);
});
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-ds01-sapbk-'));
  directories.push(dir);
  return dir;
}
function hash(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
type FixtureKind = 'pending' | 'deleted' | 'inventory' | 'schema' | 'ledger' | 'canonical' | 'wrong-key';
async function archive(kind: FixtureKind) {
  const sourceDir = directory();
  const migrationDir = directory();
  const archiveDir = directory();
  const targetDir = directory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 63))
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDir, name));
  const sourcePath = join(sourceDir, 'synthetic.db');
  const source = productionDatabasePlatformPolicy.openDatabase(sourcePath, 1_000);
  databases.add(source);
  expect(runMigrations(source, migrationDir)).toHaveLength(63);
  source.exec(
    `INSERT INTO app_installations VALUES ('archive-installation',43119,1,NULL,NULL);
    INSERT INTO uc_users VALUES ('user-1','en','done',1,1);
    INSERT INTO uc_agent_registrations VALUES ('agent-1','codex','primary',1,1)`,
  );
  const digest = createHash('sha256').update('synthetic').digest('hex');
  if (kind === 'deleted') {
    source.run(
      `INSERT INTO se_sources (source_id,user_id,source_kind,stable_origin_key,origin_agent_id,connector_installation_id,
        native_session_id,source_generation,lifecycle_state,created_at_ms)
      VALUES ('deleted-source','user-1','AGENT_CONVERSATION',?,'agent-1','installation-1','session-1',1,'CONTENT_REMOVED',1)`,
      stableOriginKey('AGENT_CONVERSATION', ['agent-1', 'installation-1', 'session-1']),
    );
    source.run("INSERT INTO se_source_organizations VALUES ('deleted-source',NULL,NULL,NULL,1,1)");
  }
  source.run(
    `INSERT INTO se_connector_turns (connector_turn_id,agent_registration_id,connector_installation_id,native_session_id,native_turn_id,event_kind,
    agent_session_generation_observed,permission_generation_observed,deletion_generation_observed,payload_sha256,captured_at_ms,accepted_at_ms)
    VALUES ('accepted-turn','agent-1','installation-1','session-1','native-turn','USER_PROMPT_SUBMITTED',1,1,0,?,1,1)`,
    digest,
  );
  source.run(
    `INSERT INTO se_connector_inbox (inbox_id,connector_turn_id,bridge_request_id,payload_sha256,payload,status,due_at_ms,received_at_ms)
    VALUES ('inbox','accepted-turn','bridge',?,?,'accepted',1,1)`,
    digest,
    Buffer.from('synthetic'),
  );
  let schemaVersion = 63;
  if (kind === 'canonical') {
    const migration64 = readdirSync(defaultMigrationsDir).find((name) => name.startsWith('0064_'))!;
    copyFileSync(join(defaultMigrationsDir, migration64), join(migrationDir, migration64));
    expect(runMigrations(source, migrationDir)).toEqual([64]);
    source.run("UPDATE se_sources SET stable_origin_key=X'00'");
    schemaVersion = 64;
  }
  if (kind === 'ledger') source.run('UPDATE sl_schema_migrations SET sha256=? WHERE version=63', '0'.repeat(64));
  const inventory = readBackupInventory(source);
  source.disableWriteAheadLog();
  source.close();
  const credentials = new InMemorySecureCredentialStore();
  const key = await ensureBackupKey(credentials);
  const archivePath = join(archiveDir, 'synthetic.sapbk');
  const manifest = await writeBackupArchive({
    key,
    databasePath: sourcePath,
    archivePath,
    manifest: {
      createdAtMs: 1,
      installationId: 'archive-installation',
      schemaVersion: kind === 'schema' ? 62 : schemaVersion,
      inventory: kind === 'inventory' ? { ...inventory, sources: inventory.sources + 1 } : inventory,
    },
  });
  key.fill(0);
  const targetCredentials = kind === 'wrong-key' ? new InMemorySecureCredentialStore() : credentials;
  if (kind === 'wrong-key') (await ensureBackupKey(targetCredentials)).fill(0);
  const dependencies = {
    dataDir: targetDir,
    dbPath: join(targetDir, 'sapilume.db'),
    credentials: targetCredentials,
    migrationsDir: defaultMigrationsDir,
    sqliteBusyTimeoutMs: 1_000,
    physicalFiles: baselineDatabasePhysicalFiles,
    databasePolicy: productionDatabasePlatformPolicy,
  };
  return { dependencies, archivePath, manifest, sourcePath, originalArchiveHash: hash(archivePath), originalSourceHash: hash(sourcePath) };
}
function unchanged(f: Awaited<ReturnType<typeof archive>>, scratchRemoved = true) {
  expect(hash(f.archivePath)).toBe(f.originalArchiveHash);
  expect(hash(f.sourcePath)).toBe(f.originalSourceHash);
  expect(existsSync(f.dependencies.dbPath)).toBe(false);
  if (scratchRemoved) expect(readdirSync(f.dependencies.dataDir).filter((name) => name.startsWith('.sapilume-restore-'))).toEqual([]);
}

describe('DS01 authenticated original inventory before migration', () => {
  it.each(['pending', 'deleted'] as const)('authenticates schema63 %s inventory before v64 changes its owner rows', async (kind) => {
    const f = await archive(kind);
    expect(f.manifest.inventory).toMatchObject({ sources: kind === 'deleted' ? 1 : 0, pendingOwnerWork: 1 });
    const staged = await stageRestoredDatabase(f.dependencies, f.archivePath);
    databases.add(staged.stagingDb);
    expect(staged.preview).toMatchObject({ schemaVersion: 63, inventory: f.manifest.inventory });
    expect(staged.stagingDb.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 73 });
    expect(readBackupInventory(staged.stagingDb)).toMatchObject({ sources: 1, pendingOwnerWork: kind === 'deleted' ? 0 : 1 });
    const head = staged.stagingDb.get<{ generation: number; active_source_id: string | null }>(
      'SELECT generation,active_source_id FROM se_conversation_heads',
    )!;
    expect(head).toEqual({ generation: kind === 'deleted' ? 1 : 0, active_source_id: kind === 'deleted' ? null : expect.any(String) });
    const binding = staged.stagingDb.get<{ capture_source_id: string }>('SELECT capture_source_id FROM se_connector_turns')!;
    expect(binding.capture_source_id).toBe(kind === 'deleted' ? 'deleted-source' : head.active_source_id);
    expect(staged.stagingDb.get('SELECT status,payload FROM se_connector_inbox')).toEqual(
      kind === 'deleted' ? { status: 'discarded', payload: null } : { status: 'accepted', payload: Buffer.from('synthetic') },
    );
    expect(staged.stagingDb.get('SELECT count(*) AS n FROM se_source_revisions')).toEqual({ n: 0 });
    expect(staged.stagingDb.all('PRAGMA foreign_key_check')).toEqual([]);
    unchanged(f, false);
  });

  it.each([
    ['inventory', 'BACKUP_ARCHIVE_INVALID', 'authenticated inventory does not match owner tables'],
    ['schema', 'BACKUP_ARCHIVE_INVALID', 'authenticated schema version does not match the runtime ledger'],
    ['ledger', 'INCOMPATIBLE_SCHEMA_FAMILY', 'name or checksum'],
    ['canonical', 'INCOMPATIBLE_SCHEMA_FAMILY', 'canonical identity'],
    ['wrong-key', 'BACKUP_AUTHENTICATION_FAILED', null],
  ] as const)('rejects %s before any migration write and cleans only retired staging files', async (kind, code, message) => {
    const f = await archive(kind);
    const walEnables: Array<ReturnType<typeof vi.fn>> = [];
    const policy = {
      ...productionDatabasePlatformPolicy,
      openDatabase: (path: string, timeout: number) => {
        const db = productionDatabasePlatformPolicy.openDatabase(path, timeout);
        databases.add(db);
        walEnables.push(vi.spyOn(db, 'enableWriteAheadLog'));
        return db;
      },
    };
    await expect(stageRestoredDatabase({ ...f.dependencies, databasePolicy: policy }, f.archivePath)).rejects.toMatchObject({
      code,
      ...(message === null ? {} : { message: expect.stringContaining(message) }),
    });
    for (const enable of walEnables) expect(enable).not.toHaveBeenCalled();
    if (kind === 'wrong-key') expect(walEnables).toHaveLength(0);
    unchanged(f);
  });

  it.each(['closed-with-errors', 'still-open'] as const)('retains the original inventory failure through %s retirement', async (variant) => {
    const f = await archive('inventory');
    const closeFailure = new Error('synthetic close failure');
    const cleanupFailure = new Error('synthetic physical cleanup failure');
    let stage: SqliteDatabase | undefined;
    let stagePath = '';
    const cleanup = vi.fn((path: string) => {
      baselineDatabasePhysicalFiles.cleanupDatabaseFileSet(path);
      throw cleanupFailure;
    });
    const policy = {
      ...productionDatabasePlatformPolicy,
      openDatabase: (path: string, timeout: number) => {
        const db = productionDatabasePlatformPolicy.openDatabase(path, timeout);
        databases.add(db);
        stage = db;
        stagePath = path;
        const close = db.close.bind(db);
        vi.spyOn(db, 'close').mockImplementation(() => {
          if (variant === 'closed-with-errors') close();
          throw closeFailure;
        });
        return db;
      },
    };
    const failure = await stageRestoredDatabase(
      { ...f.dependencies, databasePolicy: policy, physicalFiles: { ...baselineDatabasePhysicalFiles, cleanupDatabaseFileSet: cleanup } },
      f.archivePath,
    ).catch((error) => error);
    if (variant === 'closed-with-errors') {
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors).toEqual([
        expect.objectContaining({ code: 'BACKUP_ARCHIVE_INVALID', message: expect.stringContaining('authenticated inventory') }),
        closeFailure,
        cleanupFailure,
      ]);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(stagePath);
      expect(stage!.isOpen).toBe(false);
      unchanged(f);
    } else {
      expect(failure).toBeInstanceOf(BackupFileRetirementFailed);
      expect(failure).toMatchObject({ database: stage, databasePath: stagePath, databaseFileRollbackSafe: false });
      expect(failure.errors).toEqual([expect.objectContaining({ code: 'BACKUP_ARCHIVE_INVALID' }), closeFailure]);
      expect(stage!.isOpen).toBe(true);
      expect(existsSync(stagePath)).toBe(true);
      expect(cleanup).not.toHaveBeenCalled();
      unchanged(f, false);
    }
  });
});
