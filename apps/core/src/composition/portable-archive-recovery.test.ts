import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { defaultMigrationsDir, join, runMigrations } from '../test-support/global-schema-test-support.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import { usePortableArchiveExportTestSupport } from '../test-support/portable-archive-export-test-support.js';
import { windowsPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import { PortableArchiveRecovery } from './portable-archive-recovery.js';
import { ensurePortableScratchRoot } from './portable-scratch-discipline.js';

const { databaseAt, temporaryDirectory, runner } = usePortableArchiveExportTestSupport();

describe('portable archive export recovery', () => {
  it('recovers every operation from one bounded startup window without retrying a stuck row in-process', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = new PortableArchiveExportCoordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
    });
    for (let index = 0; index < 129; index += 1) {
      operationStore.createRequested({
        operationId: `recovery-${String(index).padStart(3, '0')}`,
        userId: 'user-1',
        createdAtMs: 1,
        expiresAtMs: 2,
      });
    }

    await subject.recover(10);

    for (let index = 0; index < 129; index += 1) {
      expect(operationStore.find(`recovery-${String(index).padStart(3, '0')}`)).toMatchObject({
        state: 'FAILED',
        cleanupState: 'RELEASED',
        failureReason: 'PORTABLE_EXPORT_INTERRUPTED',
      });
    }
  });

  it('makes crash cleanup idempotent when the exact scratch leaf was removed before its receipt CAS', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const database = databaseAt(join(dataDir, 'sapilume.db'));
      runMigrations(database, defaultMigrationsDir);
      database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
      const operationStore = new SqlitePortableArchiveOperationRepository(database);
      const admissionGate = new ApplicationAdmissionGate();
      const subject = new PortableArchiveExportCoordinator({
        liveDatabase: database,
        operationStore,
        admissionGate,
        durableWorkRunner: runner(admissionGate),
        dataDir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: Date.now,
      });
      const preview = await subject.createPreview({ nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
      expect(operationStore.cancel(preview.operationId, 20)).toBe(true);
      rmSync(join(dataDir, '.sapilume-portable-scratch', preview.operationId), { recursive: true, force: true });

      await subject.recover(30);

      expect(operationStore.find(preview.operationId)).toMatchObject({ state: 'CANCELLED', cleanupState: 'RELEASED' });
    } finally {
      process.umask(previousUmask);
    }
  });

  it.runIf(process.platform === 'win32')('leaves an active operation to its executor instead of reporting scratch repair', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const database = databaseAt(join(dataDir, 'sapilume.db'));
      runMigrations(database, defaultMigrationsDir);
      database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
      const operationStore = new SqlitePortableArchiveOperationRepository(database);
      const admissionGate = new ApplicationAdmissionGate();
      const subject = new PortableArchiveExportCoordinator({
        liveDatabase: database,
        operationStore,
        admissionGate,
        durableWorkRunner: runner(admissionGate),
        dataDir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: Date.now,
      });
      const preview = await subject.createPreview({ nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
      expect(operationStore.cancel(preview.operationId, 20)).toBe(true);
      const recovery = new PortableArchiveRecovery({
        operationStore,
        admissionGate,
        dataDir,
        isOperationActive: (operationId) => operationId === preview.operationId,
        deferActiveScratchSweep: windowsPortableArchivePlatformPolicy.deferActiveScratchSweep,
        staging: windowsPortableArchivePlatformPolicy.staging,
        cleanup: windowsPortableArchivePlatformPolicy.cleanup,
        strictCleanupReceipts: windowsPortableArchivePlatformPolicy.strictCleanupReceipts,
      });
      const report = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await recovery.recover(30);
        expect(report).not.toHaveBeenCalled();
        expect(existsSync(join(dataDir, '.sapilume-portable-scratch', preview.operationId))).toBe(true);
      } finally {
        report.mockRestore();
      }
      await subject.recover(32);
      expect(operationStore.find(preview.operationId)).toMatchObject({ state: 'CANCELLED', cleanupState: 'RELEASED' });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', preview.operationId))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('reports but never removes a foreign entry beneath the canonical scratch root', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = new PortableArchiveExportCoordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
    });
    const scratch = ensurePortableScratchRoot(dataDir, (detail) => new Error(detail));
    const foreign = join(scratch.path, 'foreign-entry');
    writeFileSync(foreign, 'foreign', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const report = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await subject.recover(10);
      expect(existsSync(foreign)).toBe(true);
      expect(report).toHaveBeenCalledWith(expect.stringContaining('foreign scratch entry was left untouched'));
    } finally {
      report.mockRestore();
    }
  });
});
