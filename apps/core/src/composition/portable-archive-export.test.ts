import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { describe, expect, it, vi } from 'vitest';
import { WindowsDatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { defaultMigrationsDir, join, runMigrations } from '../test-support/global-schema-test-support.js';
import { createManagedDestination, portableTargetBinding } from './fs-target-discipline.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import { usePortableArchiveExportTestSupport } from '../test-support/portable-archive-export-test-support.js';
import { windowsPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';

const { coordinator, databaseAt, temporaryDirectory, windowsDatabaseAt, runner, writer: createWriter } = usePortableArchiveExportTestSupport();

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
      const subject = coordinator({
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
        databaseSchemaVersion: 32,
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

  it('keeps the snapshot platform boundary and suspends claims before cut mutation exclusivity', async () => {
    const dataDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const durableWorkRunner = runner(admissionGate);
    const events: string[] = [];
    let suspensionDepth = 0;
    let maximumSuspensionDepth = 0;
    const suspend = durableWorkRunner.withClaimsSuspended.bind(durableWorkRunner);
    vi.spyOn(durableWorkRunner, 'withClaimsSuspended').mockImplementation((operation) =>
      suspend(async () => {
        suspensionDepth += 1;
        maximumSuspensionDepth = Math.max(maximumSuspensionDepth, suspensionDepth);
        events.push('suspend');
        try {
          return await operation();
        } finally {
          suspensionDepth -= 1;
        }
      }),
    );
    const waitForCheckpoint = database.waitForWriteAheadLogCheckpoint.bind(database);
    vi.spyOn(database, 'waitForWriteAheadLogCheckpoint').mockImplementation(async () => {
      events.push(`wait:${suspensionDepth}`);
      await waitForCheckpoint();
    });
    const backup = database.backupOwnedTarget.bind(database);
    vi.spyOn(database, 'backupOwnedTarget').mockImplementation(async (...args) => {
      events.push(`backup:${suspensionDepth}`);
      await backup(...args);
    });
    const recordSnapshotIdentity = operationStore.recordSnapshotIdentity.bind(operationStore);
    vi.spyOn(operationStore, 'recordSnapshotIdentity').mockImplementation((...args) => {
      events.push(`identity:${suspensionDepth}`);
      return recordSnapshotIdentity(...args);
    });
    const stageCut = operationStore.stageCut.bind(operationStore);
    vi.spyOn(operationStore, 'stageCut').mockImplementation((...args) => {
      events.push(`stage:${suspensionDepth}`);
      return stageCut(...args);
    });
    const markCutReady = operationStore.markCutReady.bind(operationStore);
    vi.spyOn(operationStore, 'markCutReady').mockImplementation((...args) => {
      events.push(`ready:${suspensionDepth}`);
      return markCutReady(...args);
    });
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner,
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });

    await subject.createPreview({
      operationId: '6ee3c4fe-f1b9-4b04-8a70-72aa5e09f90b',
      nowMs: 10,
      expiresAtMs: 100,
      runMutationExclusive: async (operation) => {
        events.push(`exclusive:${suspensionDepth}`);
        await operation();
      },
    });

    expect(events).toEqual(['suspend', 'wait:1', 'backup:1', 'identity:0', 'stage:0', 'suspend', 'exclusive:1', 'ready:1']);
    expect(maximumSuspensionDepth).toBe(1);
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
      const subject = coordinator({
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
      const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
      runMigrations(database, defaultMigrationsDir);
      database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
      const operationStore = new SqlitePortableArchiveOperationRepository(database);
      const admissionGate = new ApplicationAdmissionGate();
      const subject = coordinator({
        liveDatabase: database,
        operationStore,
        admissionGate,
        durableWorkRunner: runner(admissionGate),
        dataDir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: Date.now,
        platformPolicy: windowsPortableArchivePlatformPolicy,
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
      await expect(subject.cancel({ userId: 'user-1', operationId, nowMs: 21 })).resolves.toMatchObject({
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
      await expect(subject.prepareForDatabaseReplacement(32)).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_CUT_CONFLICT' });
      await subject.stop();
      await subject.prepareForDatabaseReplacement(32);
      expect(subject.status({ userId: 'user-1', operationId: pending.operationId })).toMatchObject({
        state: 'CANCELLED',
        cleanupState: 'RELEASED',
      });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', pending.operationId))).toBe(false);

      subject.startMaintenance(1_000);
      const resumed = await subject.createPreview({
        operationId: '6c502e24-04ee-4d5d-812a-06ee61f1f737',
        nowMs: 32,
        expiresAtMs: 100,
        userId: 'user-1',
      });
      expect(resumed.operationId).toBe('6c502e24-04ee-4d5d-812a-06ee61f1f737');
      await subject.stop();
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
      const subject = coordinator({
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

  it('keeps one Windows cancellation settlement owner while stop drains the same live export', async () => {
    const dataDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });
    const operationId = '79ed103d-d1b5-4861-b400-052920e25341';
    await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
    await subject.start({
      userId: 'user-1',
      operationId,
      passphrase: 'a valid portable passphrase',
      destinationPath: join(temporaryDirectory(), 'cancel-stop.sappa'),
      nowMs: 20,
    });

    const cancellation = subject.cancel({ userId: 'user-1', operationId, nowMs: 21 });
    const stopping = subject.stop();

    const [cancelled, stopped] = await Promise.allSettled([cancellation, stopping]);
    expect(cancelled).toMatchObject({ status: 'fulfilled', value: { state: 'CANCELLED', cleanupState: 'RELEASED' } });
    expect(stopped).toEqual({ status: 'fulfilled', value: undefined });
    expect(operationStore.find(operationId)).toMatchObject({ state: 'CANCELLED', cleanupState: 'RELEASED' });
    expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
  });

  it('fences a start that was awaiting admission before any ENCRYPTING CAS and rejects new durable work after stop', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
    });
    const operationId = 'd151b42a-f31c-4750-bf02-60b57176586c';
    await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
    const enter = admissionGate.enter.bind(admissionGate);
    let signalAdmission!: () => void;
    const admissionStarted = new Promise<void>((resolve) => {
      signalAdmission = resolve;
    });
    let releaseAdmission!: () => void;
    const admissionHeld = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    vi.spyOn(admissionGate, 'enter').mockImplementation(async (leaseId, admission, signal) => {
      if (leaseId === `portable-export:${operationId}`) {
        signalAdmission();
        await admissionHeld;
      }
      await enter(leaseId, admission, signal);
    });
    const beginEncrypting = vi.spyOn(operationStore, 'beginEncrypting');
    const start = subject.start({
      userId: 'user-1',
      operationId,
      passphrase: 'a valid portable passphrase',
      destinationPath: join(temporaryDirectory(), 'stopped.sappa'),
      nowMs: 20,
    });
    void start.catch(() => undefined);
    await admissionStarted;

    try {
      await subject.stop();
    } finally {
      releaseAdmission();
      await start.catch(() => undefined);
    }

    await expect(start).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_CUT_CONFLICT' });
    expect(beginEncrypting).not.toHaveBeenCalled();
    expect(operationStore.find(operationId)).toMatchObject({ state: 'CUT_READY', cleanupState: 'PENDING' });
    const lateOperationId = '805d623c-0c14-4676-81a8-496e6c4a2494';
    await expect(subject.createPreview({ operationId: lateOperationId, nowMs: 30, expiresAtMs: 100 })).rejects.toMatchObject({
      code: 'PORTABLE_ARCHIVE_CUT_CONFLICT',
    });
    expect(operationStore.find(lateOperationId)).toBeNull();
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
      const subject = coordinator({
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
      const writer = createWriter({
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
      const subject = coordinator({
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
      const writer = createWriter({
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
      const subject = coordinator({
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
      const writer = createWriter({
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

  it.runIf(process.platform === 'win32')('never guesses a Windows staging owner while releasing its independent scratch owner', async () => {
    const dataDir = temporaryDirectory();
    const destinationDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });
    const operationId = '0df19380-b2e8-4772-a734-d812ae9548e9';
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
    const writer = createWriter({
      parent: destination.parent,
      leafName: stagingLeaf,
      invalid: (detail) => new Error(detail),
    });
    await writer.write(Buffer.from('unowned staging bytes'));
    writer.finish();

    await subject.recover(30);

    expect(operationStore.find(operationId)).toMatchObject({
      state: 'FAILED',
      cleanupState: 'CLEANUP_PENDING',
      stagingIdentityScj1: null,
    });
    expect(existsSync(join(destinationDir, stagingLeaf))).toBe(true);
    expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);

    const receipt = vi.spyOn(operationStore, 'markCleanupPending').mockReturnValue(false);
    try {
      await expect(subject.recover(32)).rejects.toBeInstanceOf(AggregateError);
      expect(receipt).toHaveBeenCalledTimes(2);
      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'CLEANUP_PENDING' });
      expect(existsSync(join(destinationDir, stagingLeaf))).toBe(true);
    } finally {
      receipt.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('releases a Windows staging inode only after its post-create identity is durable', async () => {
    const dataDir = temporaryDirectory();
    const destinationDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });
    const operationId = 'df1b8611-6d5d-4776-a0ca-213d0aff31fb';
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
    const writer = createWriter({
      parent: destination.parent,
      leafName: stagingLeaf,
      invalid: (detail) => new Error(detail),
    });
    windowsPortableArchivePlatformPolicy.staging.recordCreated({
      operationId,
      createdIdentity: () => writer.createdIdentity(),
      operationStore,
      nowMs: 22,
      invalid: (detail) => new Error(detail),
    });
    await writer.write(Buffer.from('owned staging bytes'));
    writer.finish();

    await subject.recover(30);

    expect(operationStore.find(operationId)).toMatchObject({
      state: 'FAILED',
      cleanupState: 'RELEASED',
      stagingIdentityScj1: expect.any(Buffer),
    });
    expect(existsSync(join(destinationDir, stagingLeaf))).toBe(false);
    expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('persists the production Windows staging identity after create and before the first archive write', async () => {
    const dataDir = temporaryDirectory();
    const destinationDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });
    const operationId = 'f4ad2b85-3a1e-4ec6-af16-24c9a9d0b4d1';
    await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
    const destinationPath = join(destinationDir, 'portable.sappa');
    const stagingPath = join(destinationDir, `.sapilume-${operationId}.sappa-staging`);
    const recordStagingIdentity = operationStore.recordStagingIdentity.bind(operationStore);
    const record = vi.spyOn(operationStore, 'recordStagingIdentity').mockImplementation((...args) => {
      expect(existsSync(stagingPath)).toBe(true);
      expect(statSync(stagingPath).size).toBe(0);
      expect(operationStore.find(operationId)).toMatchObject({ state: 'ENCRYPTING', targetBinding: expect.any(Object) });
      return recordStagingIdentity(...args);
    });

    await expect(
      subject.export({
        operationId,
        passphrase: 'a valid portable passphrase',
        destinationPath,
        nowMs: 20,
      }),
    ).resolves.toMatchObject({ bytes: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });

    expect(record).toHaveBeenCalledTimes(1);
    expect(operationStore.find(operationId)).toMatchObject({
      state: 'COMPLETED',
      cleanupState: 'RELEASED',
      stagingIdentityScj1: expect.any(Buffer),
      publishIntent: { stagingIdentityScj1: expect.any(Buffer) },
    });
    expect(existsSync(stagingPath)).toBe(false);
    expect(existsSync(destinationPath)).toBe(true);

    const rejectedOperationId = 'ef60ced5-d163-45e5-bcf2-a647b7758cb1';
    await subject.createPreview({ operationId: rejectedOperationId, nowMs: 30, expiresAtMs: 100, userId: 'user-1' });
    const rejectedDestinationPath = join(destinationDir, 'rejected.sappa');
    const rejectedStagingPath = join(destinationDir, `.sapilume-${rejectedOperationId}.sappa-staging`);
    record.mockImplementationOnce(() => {
      expect(existsSync(rejectedStagingPath)).toBe(true);
      expect(statSync(rejectedStagingPath).size).toBe(0);
      return false;
    });

    await expect(
      subject.export({
        operationId: rejectedOperationId,
        passphrase: 'a valid portable passphrase',
        destinationPath: rejectedDestinationPath,
        nowMs: 40,
      }),
    ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_CUT_FAILED' });

    expect(record).toHaveBeenCalledTimes(2);
    expect(operationStore.find(rejectedOperationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED', stagingIdentityScj1: null });
    expect(existsSync(rejectedStagingPath)).toBe(false);
    expect(existsSync(join(dataDir, '.sapilume-portable-scratch', rejectedOperationId))).toBe(false);

    const replacedOperationId = '2c6969ef-d564-41e8-9487-85b29b3e5681';
    await subject.createPreview({ operationId: replacedOperationId, nowMs: 50, expiresAtMs: 100, userId: 'user-1' });
    const replacedDestinationPath = join(destinationDir, 'replaced.sappa');
    const replacedStagingPath = join(destinationDir, `.sapilume-${replacedOperationId}.sappa-staging`);
    const displacedStagingPath = join(destinationDir, `.sapilume-${replacedOperationId}.sappa-displaced`);
    record.mockImplementationOnce(() => {
      renameSync(replacedStagingPath, displacedStagingPath);
      writeFileSync(replacedStagingPath, 'replacement bytes');
      secureNativeFiles.sealWindowsOwnerOnlyPath(replacedStagingPath, false);
      return false;
    });

    await expect(
      subject.export({
        operationId: replacedOperationId,
        passphrase: 'a valid portable passphrase',
        destinationPath: replacedDestinationPath,
        nowMs: 60,
      }),
    ).rejects.toBeInstanceOf(AggregateError);

    expect(operationStore.find(replacedOperationId)).toMatchObject({
      state: 'FAILED',
      cleanupState: 'CLEANUP_PENDING',
      stagingIdentityScj1: null,
    });
    expect(readFileSync(replacedStagingPath, 'utf8')).toBe('replacement bytes');
    expect(existsSync(displacedStagingPath)).toBe(true);
    expect(existsSync(join(dataDir, '.sapilume-portable-scratch', replacedOperationId))).toBe(false);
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
      const subject = coordinator({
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
      const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
      runMigrations(database, defaultMigrationsDir);
      database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
      const operationStore = new SqlitePortableArchiveOperationRepository(database);
      const admissionGate = new ApplicationAdmissionGate();
      const subject = coordinator({
        liveDatabase: database,
        operationStore,
        admissionGate,
        durableWorkRunner: runner(admissionGate),
        dataDir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: Date.now,
        platformPolicy: windowsPortableArchivePlatformPolicy,
      });
      const cancelled = await subject.createPreview({ nowMs: 10, expiresAtMs: 100, userId: 'user-1' });

      await expect(subject.cancel({ userId: 'user-1', operationId: cancelled.operationId, nowMs: 20 })).resolves.toMatchObject({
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
      const subject = coordinator({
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
      let previewPromise: ReturnType<typeof subject.createPreview> | undefined;
      try {
        previewPromise = subject.createPreview({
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
        await previewPromise?.catch(() => undefined);
        backup.mockRestore();
        await subject.stopMaintenance();
      }
    } finally {
      process.umask(previousUmask);
    }
  });

  it.runIf(process.platform === 'win32')('retains a failed cut until its backup child is exactly reaped', async () => {
    const dataDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    const operationId = '80e8b765-0697-4f84-a2c0-a22470120077';
    vi.spyOn(database, 'backupOwnedTarget').mockRejectedValue(
      new WindowsDatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT')),
    );

    try {
      await expect(subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100 })).rejects.toMatchObject({
        code: 'PORTABLE_ARCHIVE_CUT_FAILED',
      });
      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'CLEANUP_PENDING' });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(true);
      await expect(subject.stop()).rejects.toThrow('PORTABLE_ARCHIVE_BACKUP_CHILD_UNREAPED');

      resolveSettlement();
      await settlement;
      await Promise.resolve();

      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
      await expect(subject.stop()).resolves.toBeUndefined();
    } finally {
      resolveSettlement();
      await settlement.catch(() => undefined);
      await Promise.resolve();
    }
  });

  it.runIf(process.platform === 'win32')('fails explicitly when the deferred cleanup receipt CAS rejects without dropping the child fence', async () => {
    const dataDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const operationStore = new SqlitePortableArchiveOperationRepository(database);
    vi.spyOn(operationStore, 'markCleanupPending').mockReturnValueOnce(false);
    const admissionGate = new ApplicationAdmissionGate();
    const subject = coordinator({
      liveDatabase: database,
      operationStore,
      admissionGate,
      durableWorkRunner: runner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: Date.now,
      platformPolicy: windowsPortableArchivePlatformPolicy,
    });
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    const operationId = '0ec2dcb8-d4cc-457a-a895-81fa0a2148e4';
    const unreaped = new WindowsDatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    vi.spyOn(database, 'backupOwnedTarget').mockRejectedValue(unreaped);

    try {
      const result = await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100 }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(result).toBeInstanceOf(AggregateError);
      expect((result as AggregateError).errors[0]).toBe(unreaped);
      expect(((result as AggregateError).errors[1] as Error).message).toBe('PORTABLE_ARCHIVE_DEFERRED_RECEIPT_CAS_REJECTED');
      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'PENDING' });
      await expect(subject.stop()).rejects.toThrow('PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILED');

      resolveSettlement();
      await settlement;
      await Promise.resolve();
      await Promise.resolve();

      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
      await expect(subject.stop()).resolves.toBeUndefined();
    } finally {
      resolveSettlement();
      await settlement.catch(() => undefined);
      await Promise.resolve();
      await Promise.resolve();
    }
  });

  it('settles its own admission cancellation while stopping maintenance behind a closed gate', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    const admissionGate = new ApplicationAdmissionGate();
    admissionGate.close();
    const subject = coordinator({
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
    const subject = coordinator({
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
});
