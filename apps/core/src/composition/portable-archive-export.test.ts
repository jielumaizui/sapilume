import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../test-support/global-schema-test-support.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import { createManagedDestination, createOwnerOnlyRegularFileWriter, portableTargetBinding } from './fs-target-discipline.js';
import { ensurePortableScratchRoot } from './portable-scratch-discipline.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

function runner(admissionGate: ApplicationAdmissionGate): DurableWorkRunner {
  return new DurableWorkRunner({
    registry: new OwnerWorkRegistry(),
    admissionGate,
    lanes: {
      CAPTURE: { claimLimit: 1, concurrency: 1 },
      MODEL: { claimLimit: 1, concurrency: 1 },
      MAINTENANCE: { claimLimit: 1, concurrency: 1 },
    },
    onUnexpectedFailure: () => undefined,
  });
}

async function waitForReleasedTerminal(
  subject: PortableArchiveExportCoordinator,
  operationId: string,
): Promise<ReturnType<PortableArchiveExportCoordinator['status']>> {
  let latest: ReturnType<PortableArchiveExportCoordinator['status']> = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = subject.status({ userId: 'user-1', operationId });
    latest = status;
    if (
      status !== null &&
      status.cleanupState === 'RELEASED' &&
      !['ENCRYPTING', 'VERIFYING', 'PUBLISH_INTENT', 'PUBLISHING', 'CLEANUP_PENDING'].includes(status.state)
    ) {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`portable archive operation did not reach a terminal state: ${JSON.stringify(latest)}`);
}

/** Timer-owned maintenance has no test callback or second state owner, so use one bounded observation window. */
async function waitForState(
  subject: PortableArchiveExportCoordinator,
  operationId: string,
  expectedState: string,
): Promise<ReturnType<PortableArchiveExportCoordinator['status']>> {
  let latest: ReturnType<PortableArchiveExportCoordinator['status']> = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    latest = subject.status({ userId: 'user-1', operationId });
    if (latest?.state === expectedState) return latest;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`portable archive operation did not reach ${expectedState}: ${JSON.stringify(latest)}`);
}

describe('portable archive export coordinator', () => {
  it('creates one durable snapshot cut and pin inventory before the short mutation-exclusive commit', async () => {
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

      const preview = await subject.createPreview({
        operationId: 'f4afc4f6-319e-4b02-84de-2ed7f164b6b2',
        nowMs: 10,
        expiresAtMs: 100,
      });

      expect(preview).toMatchObject({
        userId: 'user-1',
        pinCount: 0,
        totalItems: 2,
        restoreEpoch: 0,
        databaseSchemaVersion: 31,
      });
      expect(preview.snapshotSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(operationStore.find(preview.operationId)).toMatchObject({
        state: 'CUT_READY',
        totalItems: 2,
        totalBytes: preview.totalBytes,
      });
      const exported = await subject.export({
        operationId: preview.operationId,
        passphrase: 'a valid portable passphrase',
        destinationPath: join(temporaryDirectory(), 'portable.sappa'),
        nowMs: 20,
      });
      expect(exported).toMatchObject({ bytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(operationStore.find(preview.operationId)).toMatchObject({
        state: 'COMPLETED',
        cleanupState: 'RELEASED',
      });
    } finally {
      process.umask(previousUmask);
    }
  });

  it('rejects an invalid passphrase before it changes the durable preview or creates a public staging leaf', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const destinationDir = temporaryDirectory();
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
      const operationId = '3e75ce3f-3590-49ed-a760-4ac9913c21d6';
      await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100 });

      await expect(
        subject.export({
          operationId,
          passphrase: 'short',
          destinationPath: join(destinationDir, 'portable.sappa'),
          nowMs: 20,
        }),
      ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_CUT_FAILED' });

      expect(operationStore.find(operationId)).toMatchObject({
        state: 'CUT_READY',
        cleanupState: 'PENDING',
      });
      expect(existsSync(join(destinationDir, `.sapilume-${operationId}.sappa-staging`))).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(true);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('cancels a live encryption operation and releases its exact cut without publishing', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const destinationDir = temporaryDirectory();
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
      const operationId = 'c5e6d6d2-28f0-4e4a-bd3d-82d9e7a6cf11';
      const destinationPath = join(destinationDir, 'cancelled.sappa');
      await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });

      await expect(
        subject.start({
          userId: 'user-1',
          operationId,
          passphrase: 'a valid portable passphrase',
          destinationPath,
          nowMs: 20,
        }),
      ).resolves.toMatchObject({ state: 'ENCRYPTING' });
      expect(subject.cancel({ userId: 'user-1', operationId, nowMs: 21 })).toMatchObject({ state: 'CANCELLED' });

      await expect(waitForReleasedTerminal(subject, operationId)).resolves.toMatchObject({
        state: 'CANCELLED',
        cleanupState: 'RELEASED',
      });
      expect(existsSync(destinationPath)).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);

      const pending = await subject.createPreview({
        operationId: '9cd6a344-49de-4dd3-a489-082a0903baca',
        nowMs: 30,
        expiresAtMs: 100,
        userId: 'user-1',
      });
      await subject.prepareForDatabaseReplacement(31);
      expect(subject.status({ userId: 'user-1', operationId: pending.operationId })).toMatchObject({
        state: 'CANCELLED',
        cleanupState: 'RELEASED',
      });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', pending.operationId))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('aborts and drains a detached export before its database can close', async () => {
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
      const operationId = 'd4787396-95ca-42a4-ad3e-4069d0ce4ad8';
      await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
      await subject.start({
        userId: 'user-1',
        operationId,
        passphrase: 'a valid portable passphrase',
        destinationPath: join(temporaryDirectory(), 'shutdown.sappa'),
        nowMs: 20,
      });

      await subject.stop();

      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('finishes an exact PUBLISH_INTENT after a restart without replacing a target', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const destinationDir = temporaryDirectory();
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
      const operationId = 'bbe136a2-1eb1-4e7f-a969-1b3404293f01';
      await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100 });
      expect(operationStore.beginEncrypting(operationId, 20)).toBe(true);

      const destination = createManagedDestination({
        dataDir,
        requested: join(destinationDir, 'portable.sappa'),
        defaultPath: () => join(destinationDir, 'portable.sappa'),
        invalid: (detail) => new Error(detail),
        requiredExtension: '.sappa',
      });
      const binding = portableTargetBinding(destination, (detail) => new Error(detail));
      expect(
        operationStore.recordTargetBinding(
          operationId,
          {
            targetParentIdentityScj1: binding.parentIdentityScj1,
            targetLeafName: binding.leafName,
            targetPathToken: binding.pathToken,
          },
          21,
        ),
      ).toBe(true);
      expect(operationStore.beginVerifying(operationId, 22)).toBe(true);
      const writer = createOwnerOnlyRegularFileWriter({
        parent: destination.parent,
        leafName: `.sapilume-${operationId}.sappa-staging`,
        invalid: (detail) => new Error(detail),
      });
      const bytes = Buffer.from('previously verified archive bytes', 'utf8');
      await writer.write(bytes);
      const staged = writer.finish();
      const stagingIdentity = Buffer.from(
        canonicalJsonScj1({
          bytes: staged.size,
          dev: staged.dev.toString(),
          ino: staged.ino.toString(),
          mtimeNs: staged.mtimeNs.toString(),
          schema: 'PORTABLE_FILE_IDENTITY_V1',
        }),
        'utf8',
      );
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      try {
        expect(
          operationStore.recordPublishIntent(
            operationId,
            {
              targetParentIdentityScj1: binding.parentIdentityScj1,
              targetLeafName: binding.leafName,
              targetPathToken: binding.pathToken,
              stagingIdentityScj1: stagingIdentity,
              expectedSha256: sha256,
              expectedBytes: bytes.length,
            },
            22,
          ),
        ).toBe(true);
      } finally {
        binding.parentIdentityScj1.fill(0);
        stagingIdentity.fill(0);
      }

      await subject.recover(30);

      expect(readFileSync(destination.path)).toEqual(bytes);
      expect(operationStore.find(operationId)).toMatchObject({
        state: 'COMPLETED',
        cleanupState: 'RELEASED',
      });
      expect(existsSync(join(destinationDir, `.sapilume-${operationId}.sappa-staging`))).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('fails closed on a mismatched PUBLISHING target and never replaces the user file', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const destinationDir = temporaryDirectory();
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
      const operationId = 'a65b831b-b351-4d5b-a9e1-3f5da3504fcd';
      await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100 });
      expect(operationStore.beginEncrypting(operationId, 20)).toBe(true);
      const destination = createManagedDestination({
        dataDir,
        requested: join(destinationDir, 'portable.sappa'),
        defaultPath: () => join(destinationDir, 'portable.sappa'),
        invalid: (detail) => new Error(detail),
        requiredExtension: '.sappa',
      });
      const binding = portableTargetBinding(destination, (detail) => new Error(detail));
      expect(
        operationStore.recordTargetBinding(
          operationId,
          {
            targetParentIdentityScj1: binding.parentIdentityScj1,
            targetLeafName: binding.leafName,
            targetPathToken: binding.pathToken,
          },
          21,
        ),
      ).toBe(true);
      expect(operationStore.beginVerifying(operationId, 22)).toBe(true);
      const writer = createOwnerOnlyRegularFileWriter({
        parent: destination.parent,
        leafName: `.sapilume-${operationId}.sappa-staging`,
        invalid: (detail) => new Error(detail),
      });
      const bytes = Buffer.from('verified staging bytes', 'utf8');
      await writer.write(bytes);
      const staged = writer.finish();
      const stagingIdentity = Buffer.from(
        canonicalJsonScj1({
          bytes: staged.size,
          dev: staged.dev.toString(),
          ino: staged.ino.toString(),
          mtimeNs: staged.mtimeNs.toString(),
          schema: 'PORTABLE_FILE_IDENTITY_V1',
        }),
        'utf8',
      );
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      try {
        expect(
          operationStore.recordPublishIntent(
            operationId,
            {
              targetParentIdentityScj1: binding.parentIdentityScj1,
              targetLeafName: binding.leafName,
              targetPathToken: binding.pathToken,
              stagingIdentityScj1: stagingIdentity,
              expectedSha256: sha256,
              expectedBytes: bytes.length,
            },
            22,
          ),
        ).toBe(true);
      } finally {
        binding.parentIdentityScj1.fill(0);
        stagingIdentity.fill(0);
      }
      expect(operationStore.beginPublishing(operationId, 23)).toBe(true);
      writeFileSync(destination.path, 'unrelated target bytes', { encoding: 'utf8', flag: 'wx', mode: 0o600 });

      await subject.recover(30);

      expect(readFileSync(destination.path, 'utf8')).toBe('unrelated target bytes');
      expect(operationStore.find(operationId)).toMatchObject({
        state: 'FAILED',
        cleanupState: 'RELEASED',
        failureReason: 'PORTABLE_PUBLISH_RECOVERY_FAILED',
      });
      expect(existsSync(join(destinationDir, `.sapilume-${operationId}.sappa-staging`))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('releases an interrupted pre-verification staging leaf from the durable target binding', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const destinationDir = temporaryDirectory();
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
      const operationId = 'ec4b0a18-6132-4571-b9fe-4522c3223935';
      await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
      expect(operationStore.beginEncrypting(operationId, 20)).toBe(true);
      const destination = createManagedDestination({
        dataDir,
        requested: join(destinationDir, 'portable.sappa'),
        defaultPath: () => join(destinationDir, 'portable.sappa'),
        invalid: (detail) => new Error(detail),
        requiredExtension: '.sappa',
      });
      const binding = portableTargetBinding(destination, (detail) => new Error(detail));
      try {
        expect(
          operationStore.recordTargetBinding(
            operationId,
            {
              targetParentIdentityScj1: binding.parentIdentityScj1,
              targetLeafName: binding.leafName,
              targetPathToken: binding.pathToken,
            },
            21,
          ),
        ).toBe(true);
      } finally {
        binding.parentIdentityScj1.fill(0);
      }
      const stagingLeaf = `.sapilume-${operationId}.sappa-staging`;
      const writer = createOwnerOnlyRegularFileWriter({
        parent: destination.parent,
        leafName: stagingLeaf,
        invalid: (detail) => new Error(detail),
      });
      await writer.write(Buffer.from('incomplete archive bytes'));
      writer.finish();

      await subject.recover(30);

      expect(operationStore.find(operationId)).toMatchObject({
        state: 'FAILED',
        cleanupState: 'RELEASED',
        failureReason: 'PORTABLE_EXPORT_INTERRUPTED',
      });
      expect(existsSync(join(destinationDir, stagingLeaf))).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('starts from the durable cut, publishes asynchronously and exposes only a safe status projection', async () => {
    const previousUmask = process.umask(0o077);
    try {
      const dataDir = temporaryDirectory();
      const destinationDir = temporaryDirectory();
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

      expect(subject.status({ userId: 'another-user', operationId: preview.operationId })).toBeNull();
      await expect(
        subject.start({
          userId: 'user-1',
          operationId: preview.operationId,
          passphrase: 'a valid portable passphrase',
          destinationPath: join(destinationDir, 'portable.sappa'),
          nowMs: 20,
        }),
      ).resolves.toMatchObject({ state: 'ENCRYPTING', totalItems: preview.totalItems });

      const allLease = 'portable-archive-test-all';
      await admissionGate.enter(allLease, 'MUTATION');
      let allEntered = false;
      const allBarrier = admissionGate.runExclusive(allLease, 'ALL', async () => {
        allEntered = true;
      });
      await Promise.resolve();
      expect(allEntered).toBe(false);

      await expect(waitForReleasedTerminal(subject, preview.operationId)).resolves.toMatchObject({
        state: 'COMPLETED',
        archive: { bytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
      });
      await expect(allBarrier).resolves.toBeUndefined();
      admissionGate.leave(allLease);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('expires or cancels a durable cut by releasing its operation-owned resources', async () => {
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
      const cancelled = await subject.createPreview({ nowMs: 10, expiresAtMs: 100, userId: 'user-1' });

      expect(subject.cancel({ userId: 'user-1', operationId: cancelled.operationId, nowMs: 20 })).toMatchObject({
        state: 'CANCELLED',
        cleanupState: 'RELEASED',
      });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', cancelled.operationId))).toBe(false);

      const expired = await subject.createPreview({ nowMs: 30, expiresAtMs: 31, userId: 'user-1' });
      await expect(
        subject.start({
          userId: 'user-1',
          operationId: expired.operationId,
          passphrase: 'a valid portable passphrase',
          destinationPath: join(temporaryDirectory(), 'portable.sappa'),
          nowMs: 31,
        }),
      ).resolves.toMatchObject({ state: 'EXPIRED', cleanupState: 'RELEASED' });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', expired.operationId))).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('does not let periodic recovery claim a live preview and expires an abandoned cut continuously', async () => {
    const previousUmask = process.umask(0o077);
    const nowMs = Date.now();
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
      const originalBackup = database.backup.bind(database);
      let signalBackupStarted!: () => void;
      const backupStarted = new Promise<void>((resolve) => {
        signalBackupStarted = resolve;
      });
      let releaseBackup!: () => void;
      const heldBackup = new Promise<void>((resolve) => {
        releaseBackup = resolve;
      });
      const backup = vi.spyOn(database, 'backup').mockImplementation(async (path) => {
        signalBackupStarted();
        await heldBackup;
        await originalBackup(path);
      });
      subject.startMaintenance(1);
      try {
        const previewPromise = subject.createPreview({
          operationId: '0df07a55-d487-470a-8327-6a4e2167e1b6',
          nowMs,
          expiresAtMs: nowMs + 20,
          userId: 'user-1',
        });
        await backupStarted;
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(operationStore.find('0df07a55-d487-470a-8327-6a4e2167e1b6')).toMatchObject({ state: 'PREPARING_CUT' });

        releaseBackup();
        const preview = await previewPromise;
        await expect(waitForState(subject, preview.operationId, 'EXPIRED')).resolves.toMatchObject({
          cleanupState: 'RELEASED',
        });
        expect(existsSync(join(dataDir, '.sapilume-portable-scratch', preview.operationId))).toBe(false);
      } finally {
        releaseBackup();
        backup.mockRestore();
        await subject.stopMaintenance();
      }
    } finally {
      process.umask(previousUmask);
    }
  });

  it('settles its own admission cancellation while stopping maintenance behind a closed gate', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    const admissionGate = new ApplicationAdmissionGate();
    admissionGate.close();
    const subject = new PortableArchiveExportCoordinator({
      liveDatabase: database,
      operationStore: new SqlitePortableArchiveOperationRepository(database),
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
    });

    subject.startMaintenance(1_000);

    await expect(subject.stopMaintenance()).resolves.toBeUndefined();
  });

  it('does not disguise a structural maintenance failure as normal shutdown', async () => {
    class FailingAdmissionGate extends ApplicationAdmissionGate {
      override async enter(_leaseId: string, _admission: 'READ' | 'MUTATION', signal?: AbortSignal): Promise<void> {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
        throw new Error('STRUCTURAL_MAINTENANCE_FAILURE');
      }
    }

    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    const admissionGate = new FailingAdmissionGate();
    const subject = new PortableArchiveExportCoordinator({
      liveDatabase: database,
      operationStore: new SqlitePortableArchiveOperationRepository(database),
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
    });

    subject.startMaintenance(1_000);

    await expect(subject.stopMaintenance()).rejects.toThrow('STRUCTURAL_MAINTENANCE_FAILURE');
  });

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
