import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';
import { highestAvailableMigrationVersion } from '../adapters/sqlite/migrations.js';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { defaultMigrationsDir, join, runMigrations } from '../test-support/global-schema-test-support.js';
import { usePortableArchiveExportTestSupport } from '../test-support/portable-archive-export-test-support.js';
import { createManagedDestination, portableTargetBinding } from './fs-target-discipline.js';
import { PortableArchiveFileInventoryJournal } from './portable-archive-files.js';
import { windowsPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import '../test-support/portable-archive-export-windows-cases.js';

const { coordinator, databaseAt, temporaryDirectory, windowsDatabaseAt, runner, writer: createWriter } = usePortableArchiveExportTestSupport();

describe('portable archive export coordinator', () => {
  it('waits for its active executor cleanup before Windows cancellation releases resources', async () => {
    let releaseIdle!: () => void;
    const idle = new Promise<void>((resolve) => {
      releaseIdle = resolve;
    });
    const releaseResources = vi.fn(() => true);
    let released = false;
    releaseResources.mockImplementation(() => {
      released = true;
      return true;
    });

    const settlement = windowsPortableArchivePlatformPolicy.cancellation.settle({
      wasActive: true,
      waitForIdle: () => idle,
      releaseResources,
      resourcesReleased: () => released,
    });
    await Promise.resolve();

    expect(releaseResources).not.toHaveBeenCalled();
    releaseIdle();
    await expect(settlement).resolves.toBeUndefined();
    expect(releaseResources).toHaveBeenCalledOnce();
  });

  it.runIf(process.platform === 'win32')('publishes escaped keys through record, origin and content-pin ordering checks', async () => {
    const dataDir = temporaryDirectory();
    const destinationDir = temporaryDirectory();
    const database = windowsDatabaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    const keys = ['a', 'a0', 'a"', 'a\\', 'a\n', 'a\t', 'a😀', 'a𐀀'];
    database.transaction(() => {
      for (const key of keys) {
        const payload = Buffer.from(`portable body ${key}`);
        database.run("INSERT INTO uc_agent_registrations VALUES (?, 'codex', ?, 1, 1)", key, key);
        database.run(
          `INSERT INTO se_sources (
             source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms
           ) VALUES (?, 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
          key,
          Buffer.from(key),
        );
        database.run(
          'INSERT INTO se_content_objects VALUES (?, ?, ?, ?, 1, NULL)',
          key,
          createHash('sha256').update(payload).digest('hex'),
          payload.length,
          payload,
        );
        database.run(
          `
          INSERT INTO se_source_revisions (
            source_revision_id, source_id, parent_source_revision_id, revision_seq, revision_kind, completeness,
            content_id, cwd_hint, native_turn_id, permission_generation_observed, deletion_generation_observed,
            occurred_at_ms, captured_at_ms, committed_at_ms, origin
          ) VALUES (?, ?, NULL, 1, 'FILE_IMPORTED', 'COMPLETE', ?, NULL, NULL, 1, 1, NULL, 1, 1, 'LIVE')`,
          key,
          key,
          key,
        );
        database.run("INSERT INTO dl_deletion_generations VALUES ('source', ?, 1, 1)", key);
        database.run(
          `
          INSERT INTO dl_deletion_tombstones (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
          VALUES (?, 'source', ?, 1, 1, ?, 1)`,
          key,
          key,
          key,
        );
      }
    });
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
    const preview = await subject.createPreview({ nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
    const destinationPath = join(destinationDir, 'escaped-keys.sappa');
    const result = await subject.export({ operationId: preview.operationId, passphrase: 'a valid portable passphrase', destinationPath, nowMs: 20 });
    const archive = readFileSync(destinationPath);
    expect(result).toMatchObject({ bytes: archive.length, sha256: createHash('sha256').update(archive).digest('hex') });
    expect(operationStore.find(preview.operationId)).toMatchObject({ state: 'COMPLETED', cleanupState: 'RELEASED' });
    expect(existsSync(join(dataDir, '.sapilume-portable-scratch', preview.operationId))).toBe(false);
    expect(existsSync(join(destinationDir, `.sapilume-${preview.operationId}.sappa-staging`))).toBe(false);
  });

  it.runIf(process.platform === 'win32').each(['snapshot', 'inventory'] as const)(
    'retains the Windows %s failure cause through coordinator cleanup',
    async (phase) => {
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
      const operationId = 'd6d80c1a-a5e5-4261-935b-4d425f9c8ab2';
      const primary = new AggregateError([new Error('read failure'), new Error('cleanup failure')], 'injected owner failure');
      const destinationPath = join(temporaryDirectory(), 'failed.sappa');
      const entries = PortableArchiveFileInventoryJournal.prototype.entries;
      const fault =
        phase === 'snapshot'
          ? vi.spyOn(database, 'backupOwnedTarget').mockRejectedValue(primary)
          : vi.spyOn(PortableArchiveFileInventoryJournal.prototype, 'entries').mockImplementation(async function* (this: PortableArchiveFileInventoryJournal) {
              yield* entries.call(this);
              throw primary;
            });
      let failure: unknown;
      let faultCalls = 0;
      try {
        await subject.createPreview({ operationId, nowMs: 10, expiresAtMs: 100, userId: 'user-1' });
        await subject.export({ operationId, passphrase: 'a valid portable passphrase', destinationPath, nowMs: 20 });
      } catch (error) {
        failure = error;
      } finally {
        faultCalls = fault.mock.calls.length;
        fault.mockRestore();
      }
      expect(faultCalls).toBeGreaterThan(0);
      expect(failure).toMatchObject({ code: 'PORTABLE_ARCHIVE_CUT_FAILED', cause: primary });
      expect((failure as Error).cause).toBe(primary);
      expect(operationStore.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
      expect(existsSync(destinationPath)).toBe(false);
      expect(existsSync(join(dataDir, '.sapilume-portable-scratch', operationId))).toBe(false);
    },
  );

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
        databaseSchemaVersion: highestAvailableMigrationVersion(defaultMigrationsDir),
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

    await expect(
      subject.createPreview({
        operationId: '6ee3c4fe-f1b9-4b04-8a70-72aa5e09f90b',
        nowMs: 10,
        expiresAtMs: 100,
        runMutationExclusive: async (operation) => {
          events.push(`exclusive:${suspensionDepth}`);
          await operation();
        },
      }),
    ).resolves.toMatchObject({ operationId: '6ee3c4fe-f1b9-4b04-8a70-72aa5e09f90b' });

    expect(events).toEqual(['suspend', 'backup:1', 'identity:0', 'stage:0', 'suspend', 'exclusive:1', 'ready:1']);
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
    await Promise.race([
      admissionStarted,
      start.then(
        () => {
          throw new Error('portable export settled before entering admission');
        },
        (error) => {
          throw error;
        },
      ),
    ]);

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
});
