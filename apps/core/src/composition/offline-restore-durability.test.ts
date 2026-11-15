import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, SqliteDatabase } from '../adapters/sqlite/database.js';
import * as integrity from '../adapters/sqlite/database-integrity.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import { ActivityLog } from '../support/activity-log.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';
import { BACKUP_KEY_ACCOUNT, BACKUP_KEY_SERVICE } from './backup-archive.js';
import { baselineDatabasePhysicalFiles, createBackup, recoverInterruptedSwitch } from './backup-restore.js';
import * as discipline from './fs-target-discipline.js';
import * as locks from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { resolveInstallLayout } from './install-layout.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { restoreOfflineBackup } from './offline-restore.js';
import { defaultMigrationsDir } from './paths.js';

const roots: string[] = [];
const databases = new Set<SqliteDatabase>();
const batons: locks.InstallationLifecycleLockBaton[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases) if (db.isOpen) db.close();
  databases.clear();
  for (const baton of batons.splice(0)) if (baton.isHeld()) baton.release();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(hadCurrent = true) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-offline-durability-'));
  roots.push(root);
  const sourceDir = join(root, 'archive-source');
  mkdirSync(sourceDir);
  const source = openDatabase(join(sourceDir, 'sapilume.db'), 1_000);
  databases.add(source);
  runMigrations(source, defaultMigrationsDir);
  source.run("INSERT INTO app_installations VALUES ('archive-installation',43119,1,NULL,NULL)");
  source.run("INSERT INTO uc_users VALUES ('user-1','zh','done',1,1)");
  const credentials = new InMemorySecureCredentialStore();
  const backup = await createBackup(
    {
      dataDir: sourceDir,
      dbPath: join(sourceDir, 'sapilume.db'),
      credentials,
      installationId: 'archive-installation',
      migrationsDir: defaultMigrationsDir,
      sqliteBusyTimeoutMs: 1_000,
      physicalFiles: baselineDatabasePhysicalFiles,
    },
    source,
  );
  source.close();
  const target = join(root, 'target');
  mkdirSync(target);
  const layout = resolveInstallLayout({ HOME: join(root, 'synthetic-home') }, target);
  const baseLifecycle = lifecyclePayloadFixture(target, 'ACTIVE');
  const lifecycle = {
    ...baseLifecycle,
    launcherControl: {
      ...baseLifecycle.launcherControl,
      stableRuntime: { ...baseLifecycle.launcherControl.stableRuntime, root: layout.stableRuntimeRoot },
    },
  };
  const state = lifecycle.launcherControl.installationState;
  if (state.mode !== 'ACTIVE') throw new Error('fixture must be active');
  const pair = state.activePair;
  const dataDir = pair.dataDir;
  const dbPath = join(dataDir, 'sapilume.db');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(layout.controlRoot, { recursive: true });
  const baton = locks.acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
  batons.push(baton);
  new InstallationLifecycleStore(layout.lifecycleStorePath).create(lifecycle, baton);
  baton.release();
  if (hadCurrent) {
    const current = openDatabase(dbPath, 1_000);
    databases.add(current);
    runMigrations(current, defaultMigrationsDir);
    current.run(
      'INSERT INTO app_installations VALUES (?,?,1,?,?)',
      lifecycle.launcherControl.installationId,
      lifecycle.launcherControl.controlCenterPort,
      pair.dataGenerationId,
      pair.activePairBindingId,
    );
    current.run("INSERT INTO uc_users VALUES ('user-1','en','done',1,1)");
    current.checkpointWriteAheadLog();
    current.close();
  }
  const acquire = locks.acquireInstallationLifecycleLock;
  vi.spyOn(locks, 'acquireInstallationLifecycleLock').mockImplementation((...args) => {
    const held = acquire(...args);
    batons.push(held);
    return held;
  });
  const archiveDigest = createHash('sha256').update(readFileSync(backup.path)).digest('hex');
  const run = () => restoreOfflineBackup({ layout, backupPath: backup.path, platform: new MacosPlatformAdapter(credentials) });
  const assertArchive = () => expect(createHash('sha256').update(readFileSync(backup.path)).digest('hex')).toBe(archiveDigest);
  const assertDatabase = (restored: boolean) => {
    const db = openDatabase(dbPath, 1_000);
    databases.add(db);
    expect(db.pragmaValue('quick_check')).toBe('ok');
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: restored ? 1 : 0 });
    expect(db.get('SELECT installation_id,control_center_port,data_generation_id,active_pair_binding_id FROM app_installations')).toEqual({
      installation_id: lifecycle.launcherControl.installationId,
      control_center_port: lifecycle.launcherControl.controlCenterPort,
      data_generation_id: pair.dataGenerationId,
      active_pair_binding_id: pair.activePairBindingId,
    });
    expect(db.get('SELECT locale FROM uc_users')).toEqual({ locale: restored ? 'zh' : 'en' });
    expect(db.get("SELECT count(*) AS count FROM app_activity_log WHERE kind='BACKUP_RESTORED'")).toEqual({ count: restored ? 1 : 0 });
    db.close();
  };
  return { root, layout, dataDir, dbPath, run, assertArchive, assertDatabase, credentials, backupPath: backup.path, sourceDir };
}

describe.skipIf(process.platform === 'win32')('real offline SAPBK02 publication durability', () => {
  it.each([
    { mode: 'cli', retained: true },
    { mode: 'cli', retained: false },
    { mode: 'performance', retained: true },
  ] as const)(
    'keeps the real $mode process and its file owner through cancellation (late close: $retained)',
    async ({ mode, retained }) => {
      const f = await fixture();
      const resources = new TestProcessResourceOwner();
      const preload = join(f.root, 'hold-reader.mjs');
      const entry = join(f.root, 'invoke-owner.mjs');
      writeFileSync(
        preload,
        "import { openSync } from 'node:fs'; globalThis.file = openSync(process.argv[2], 'r'); " +
          "process.stdout.write('READER_READY'); setInterval(() => {}, 1000);",
      );
      // Only the child termination request is faulted. CLI, lock, archive, SQLite,
      // deadline, error propagation and late-close retirement use built production owners.
      writeFileSync(
        entry,
        `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      let raw = ''; for await (const chunk of process.stdin) raw += chunk;
      const input = JSON.parse(raw);
      process.channel?.unref();
      const originalSpawn = childProcess.spawn;
      childProcess.spawn = (command, args, options) => {
        if (!args.some(arg => arg.endsWith('/database-integrity-entry.js'))) return originalSpawn(command, args, options);
        const child = originalSpawn(command, ['--import', input.preload, ...args], options);
        if (input.retained) child.kill = () => true;
        child.stdout.on('data', chunk => {
          if (chunk.toString().includes('READER_READY')) process.send({ kind: 'ready', pid: child.pid, path: args[1] });
        });
        return child;
      };
      syncBuiltinESMExports();
      if (input.mode === 'cli') {
        const { executeRestoreCommand } = await import(pathToFileURL(input.dist + '/main.js'));
        const { MacosPlatformAdapter } = await import(pathToFileURL(input.dist + '/platform/macos-platform.js'));
        const { InMemorySecureCredentialStore } = await import(pathToFileURL(input.dist + '/platform/platform-adapter.js'));
        const credentials = new InMemorySecureCredentialStore();
        await credentials.create(input.service, input.account, input.secret);
        try { await executeRestoreCommand({ noOpen: true, dataDir: input.target, backupPath: input.backupPath }, new MacosPlatformAdapter(credentials)); }
        catch (error) { process.exitCode = 1; process.stderr.write(error.message + '\\n'); process.send({ kind: 'failed' }); }
      } else {
        process.argv = [process.execPath, input.runner, input.sourceDir, input.sourceDir + '/sapilume.db',
          input.root + '/performance.sapbk', 'archive-installation', '43119'];
        await import(pathToFileURL(input.runner));
      }
    `,
      );
      const child = resources.trackChild(spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], detached: true }), true);
      const close = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      let ready: { pid: number; path: string } | undefined;
      let failed = false;
      let stdout = '';
      let stderr = '';
      child.on('message', (message) => {
        const value = message as { kind: string; pid: number; path: string };
        if (value.kind === 'ready') ready = value;
        if (value.kind === 'failed') failed = true;
      });
      child.stdout!.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdin!.end(
        JSON.stringify({
          mode,
          retained,
          preload,
          root: f.root,
          sourceDir: f.sourceDir,
          target: f.layout.installationRoot,
          backupPath: f.backupPath,
          service: BACKUP_KEY_SERVICE,
          account: BACKUP_KEY_ACCOUNT,
          secret: await f.credentials.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT),
          dist: fileURLToPath(new URL('../../dist', import.meta.url)),
          runner: fileURLToPath(new URL('../../performance/backup-large-run-process.mjs', import.meta.url)),
        }),
      );
      try {
        await vi.waitFor(() => expect(ready, stderr).toBeDefined(), { timeout: 5_000 });
        const reader = ready!;
        expect(existsSync(reader.path)).toBe(true);
        child.kill('SIGINT');
        if (retained) {
          await vi.waitFor(() => expect(mode === 'cli' ? failed : stderr.includes('retirement remains pending')).toBe(true), { timeout: 7_000 });
          expect(child.exitCode).toBeNull();
          expect(existsSync(reader.path)).toBe(true);
          if (mode === 'cli')
            expect(() => locks.acquireInstallationLifecycleLock(f.layout.controlRoot, 'INSTALLER', nativeLockDurability)).toThrow(
              locks.InstallationLifecycleInProgress,
            );
          child.kill('SIGINT');
          child.kill('SIGTERM');
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBeNull();
          process.kill(reader.pid, 'SIGKILL');
        }
        await expect(close).resolves.toEqual({ code: 1, signal: null });
        expect(stdout).not.toContain('"databaseBytes"');
        const lock = locks.acquireInstallationLifecycleLock(f.layout.controlRoot, 'INSTALLER', nativeLockDurability);
        lock.release();
        f.assertDatabase(false);
        f.assertArchive();
      } finally {
        await resources.close();
      }
    },
    20_000,
  );

  it.each([1, 2])('retains the real lifecycle lock and staged bytes until integrity reader %s closes', async (check) => {
    const f = await fixture();
    const original = integrity.databaseFileIntegrityOk;
    let settle!: () => void;
    let reader: integrity.DatabaseIntegrityChildUnreapedError | undefined;
    let checks = 0;
    vi.spyOn(integrity, 'databaseFileIntegrityOk').mockImplementation(async (path, options) => {
      checks += 1;
      if (checks !== check) return original(path, options);
      reader = new integrity.DatabaseIntegrityChildUnreapedError(
        path,
        7334,
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
      );
      throw reader;
    });
    await expect(f.run()).rejects.toThrow();
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('expected retained reader');
    expect(existsSync(reader.databasePath)).toBe(true);
    const before = createHash('sha256').update(readFileSync(reader.databasePath)).digest('hex');
    expect(() => locks.acquireInstallationLifecycleLock(f.layout.controlRoot, 'INSTALLER', nativeLockDurability)).toThrow(
      locks.InstallationLifecycleInProgress,
    );
    f.assertDatabase(false);
    f.assertArchive();
    settle();
    await reader.settlement;
    await vi.waitFor(() => expect(batons.every((baton) => !baton.isHeld())).toBe(true));
    expect(createHash('sha256').update(readFileSync(reader.databasePath)).digest('hex')).toBe(before);
    const baton = locks.acquireInstallationLifecycleLock(f.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    baton.release();
  });
  it.each(['none', 'publish-sync', 'commit-sync', 'cleanup-once', 'cleanup-always'] as const)('%s with an existing database', async (fault) => {
    const f = await fixture();
    const sync = discipline.fsyncDirectory;
    let publication = false;
    let syncs = 0;
    let failures = 0;
    vi.spyOn(discipline, 'fsyncDirectory').mockImplementation((path) => {
      if (path === f.dataDir && (publication || existsSync(`${f.dbPath}.pre-restore`))) {
        publication = true;
        syncs += 1;
        const fail =
          (fault === 'publish-sync' && syncs === 1) ||
          (fault === 'commit-sync' && syncs === 2) ||
          (fault === 'cleanup-once' && syncs === 3) ||
          (fault === 'cleanup-always' && syncs >= 3);
        if (fail) {
          failures += 1;
          throw new Error('INJECTED_DIRECTORY_SYNC_FAILED');
        }
      }
      sync(path);
    });
    const beforeCommit = fault === 'publish-sync' || fault === 'commit-sync';
    if (beforeCommit) await expect(f.run()).rejects.toThrow('INJECTED_DIRECTORY_SYNC_FAILED');
    else await expect(f.run()).resolves.toMatchObject({ mergedCurrentState: true, cleanupPending: fault === 'cleanup-always' });
    expect(failures).toBe(fault === 'none' ? 0 : fault === 'cleanup-always' ? 2 : 1);
    f.assertArchive();
    f.assertDatabase(!beforeCommit);
    expect(existsSync(`${f.dbPath}.pre-restore`)).toBe(false);
    vi.restoreAllMocks();
    recoverInterruptedSwitch(f.dbPath);
    recoverInterruptedSwitch(f.dbPath);
    f.assertDatabase(!beforeCommit);
  });

  it.each(['validation', 'checkpoint', 'close-after', 'close-live-once', 'close-live-always'] as const)(
    'keeps handles, files and lock ownership on %s failure',
    async (fault) => {
      const f = await fixture();
      let injected = 0;
      const record = ActivityLog.prototype.record;
      const checkpoint = SqliteDatabase.prototype.checkpointWriteAheadLog;
      const close = SqliteDatabase.prototype.close;
      vi.spyOn(ActivityLog.prototype, 'record').mockImplementation(function (this: ActivityLog, ...args) {
        if (fault === 'validation' && args[0] === 'BACKUP_RESTORED') {
          injected += 1;
          throw new Error('VALIDATION_FAILED');
        }
        return record.apply(this, args);
      });
      vi.spyOn(SqliteDatabase.prototype, 'checkpointWriteAheadLog').mockImplementation(function (this: SqliteDatabase, ...args) {
        if (fault === 'checkpoint' && existsSync(`${f.dbPath}.pre-restore`)) {
          injected += 1;
          throw new Error('CHECKPOINT_FAILED');
        }
        return checkpoint.apply(this, args);
      });
      vi.spyOn(SqliteDatabase.prototype, 'close').mockImplementation(function (this: SqliteDatabase) {
        databases.add(this);
        if (fault.startsWith('close-') && existsSync(`${f.dbPath}.pre-restore`) && (injected === 0 || fault === 'close-live-always')) {
          injected += 1;
          if (fault === 'close-after') close.call(this);
          throw new Error('VALIDATOR_CLOSE_FAILED');
        }
        close.call(this);
      });
      await expect(f.run()).rejects.toThrow();
      expect(injected).toBe(fault === 'close-live-always' ? 2 : 1);
      f.assertArchive();
      if (fault === 'close-live-always') {
        expect(() => locks.acquireInstallationLifecycleLock(f.layout.controlRoot, 'INSTALLER', nativeLockDurability)).toThrow(
          locks.InstallationLifecycleInProgress,
        );
        expect([...databases].some((db) => db.isOpen)).toBe(true);
      } else {
        const baton = locks.acquireInstallationLifecycleLock(f.layout.controlRoot, 'INSTALLER', nativeLockDurability);
        baton.release();
      }
      vi.restoreAllMocks();
      for (const db of databases) if (db.isOpen) db.close();
      for (const baton of batons) if (baton.isHeld()) baton.release();
      recoverInterruptedSwitch(f.dbPath);
      f.assertDatabase(false);
    },
  );

  it('restores a fresh database with no retired cleanup or spurious pending result', async () => {
    const f = await fixture(false);
    await expect(f.run()).resolves.toMatchObject({ mergedCurrentState: false, cleanupPending: false });
    f.assertArchive();
    f.assertDatabase(true);
    expect(existsSync(`${f.dbPath}.pre-restore`)).toBe(false);
    expect(existsSync(`${f.dbPath}.pre-restore-committed`)).toBe(false);
  });
});
