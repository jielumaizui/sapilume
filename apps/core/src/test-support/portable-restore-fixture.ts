import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase as openBaselineDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { SqlitePortableRestoreOperationRepository } from '../adapters/sqlite/portable-restore-operation-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import { dataGenerationDatabasePath, prepareDataGenerationRoot } from '../composition/data-generation-materializer.js';
import type { DatabasePlatformPolicy } from '../composition/database-platform-policy.js';
import { rootIdentityV1 } from '../composition/fs-target-discipline.js';
import { type ActivePair, InstallationLifecyclePayloadSchema } from '../composition/installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from '../composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from '../composition/installation-lifecycle-store.js';
import { nativeLockDurability } from '../composition/native-lock-durability.js';
import type { PortableArchiveCryptoPolicy } from '../composition/portable-archive-format.js';
import { PortableArchiveRestoreCoordinator } from '../composition/portable-archive-restore.js';
import { baselineReadModelPublication, type ReadModelPublicationStrategy } from '../composition/read-model-publication.js';
import { WebSessionBootstrap } from '../composition/web-session-bootstrap.js';
import type { WebSessions } from '../composition/web-sessions.js';
import type { PortableRestoreOperationStore } from '../modules/data-lifecycle/portable-restore-operation-contract.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';
import { defaultMigrationsDir, runMigrations } from './global-schema-test-support.js';
import { lifecyclePayloadFixture } from './installation-lifecycle-fixture.js';

export interface PortableRestoreFixtureOptions {
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy;
  readonly databasePolicy?: Pick<DatabasePlatformPolicy, 'openDatabase'>;
  readonly restoreEpoch?: number;
  readonly serviceRef?: (installationRoot: string) => NonNullable<ReturnType<typeof lifecyclePayloadFixture>['coordinatorPayload']['serviceRef']>;
  readonly readModelPublication?: ReadModelPublicationStrategy;
}

/** Root identities are verified against the host platform; keep the durable stamp host-derived. */
const hostPlatform = process.platform === 'win32' ? ('win32' as const) : ('darwin' as const);

type DatabaseOpen = DatabasePlatformPolicy['openDatabase'];

const schemaTemplates = new Map<DatabaseOpen, Buffer>();

function openFixtureDatabase(path: string, openDatabase: DatabaseOpen) {
  const schemaTemplate = schemaTemplates.get(openDatabase);
  if (schemaTemplate === undefined) {
    const database = openDatabase(path, 5_000);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.disableWriteAheadLog();
    } catch (error) {
      cleanupAndRethrow(error, 'portable restore schema template initialization and cleanup failed', [() => database.close()]);
    }
    try {
      database.close();
    } catch (error) {
      cleanupAndRethrow(error, 'portable restore schema template close failed', [
        () => {
          if (database.isOpen) database.close();
        },
      ]);
    }
    schemaTemplates.set(openDatabase, readFileSync(path));
  } else {
    writeFileSync(path, schemaTemplate, { mode: 0o600 });
  }
  const database = openDatabase(path, 5_000);
  try {
    runMigrations(database, defaultMigrationsDir);
    return database;
  } catch (error) {
    cleanupAndRethrow(error, 'portable restore database initialization and cleanup failed', [() => database.close()]);
  }
}

/**
 * Windows maps owner-only POSIX modes onto the read-only attribute and sealed
 * artifacts may carry it; restore writability before recursive removal.
 * POSIX platforms keep their exact mode discipline and never need this pass.
 */
function restoreWindowsWritableTree(root: string): void {
  if (process.platform !== 'win32') return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) restoreWindowsWritableTree(path);
    try {
      chmodSync(path, 0o666);
    } catch {
      // A delete-pending name rejects attribute changes; the rmSync below remains the arbiter.
    }
  }
}

export function createPortableRestoreFixture(options: PortableRestoreFixtureOptions = {}) {
  const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-portable-restore-'));
  let acquiredBaton: ReturnType<typeof acquireInstallationLifecycleLock> | undefined;
  let acquiredDatabase: ReturnType<DatabaseOpen> | undefined;
  try {
    const controlRoot = join(installationRoot, 'control');
    const generationsRoot = join(installationRoot, 'generations');
    const operationsRoot = join(controlRoot, 'operations');
    for (const path of [controlRoot, operationsRoot, join(generationsRoot, 'data'), join(generationsRoot, 'executable')]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chmodSync(path, 0o700);
    }
    const base = lifecyclePayloadFixture(installationRoot, 'ACTIVE');
    if (base.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('active lifecycle fixture required');
    const original = base.launcherControl.installationState.activePair;
    mkdirSync(original.executableRoot, { recursive: true, mode: 0o700 });
    mkdirSync(join(original.executableRoot, original.uiRootRelative), { recursive: true, mode: 0o700 });
    const data = prepareDataGenerationRoot({
      generationsRoot,
      dataGenerationId: original.dataGenerationId,
      activePairBindingId: original.activePairBindingId,
      installationId: base.launcherControl.installationId,
      controlCenterPort: base.launcherControl.controlCenterPort,
      platform: hostPlatform,
    });
    const pair: ActivePair = {
      ...original,
      platform: hostPlatform,
      executableRootIdentity: rootIdentityV1(original.executableRoot, Error, hostPlatform),
      dataDir: data.dataDir,
      dataDirIdentity: data.dataDirIdentity,
      schemaVersion: 34,
      restoreEpoch: options.restoreEpoch ?? 0,
    };
    const payload = InstallationLifecyclePayloadSchema.parse({
      ...base,
      launcherControl: {
        ...base.launcherControl,
        installationState: { mode: 'ACTIVE', activePair: pair, retainedDataGeneration: null },
      },
      coordinatorPayload: {
        ...base.coordinatorPayload,
        serviceRef: options.serviceRef?.(installationRoot) ?? null,
      },
    });
    const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
    acquiredBaton = baton;
    const storePath = join(controlRoot, 'installation-lifecycle.json');
    const lifecycleStore = new InstallationLifecycleStore(storePath);
    lifecycleStore.create(payload, baton);

    const database = openFixtureDatabase(dataGenerationDatabasePath(pair.dataDir), options.databasePolicy?.openDatabase ?? openBaselineDatabase);
    acquiredDatabase = database;
    const userId = '10000000-0000-4000-8000-000000000001';
    database.run('INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, 1, 1)', userId, 'bookmark');
    const installations = new SqliteInstallationRepository(database);
    installations.create(payload.launcherControl.controlCenterPort, payload.launcherControl.installationId, 1);
    installations.bindActivePair({
      installationId: payload.launcherControl.installationId,
      controlCenterPort: payload.launcherControl.controlCenterPort,
      dataGenerationId: pair.dataGenerationId,
      activePairBindingId: pair.activePairBindingId,
    });
    const sessions = new SqliteWebSessionRepository(database, 60_000);
    sessions.issue();
    const operations = new SqlitePortableRestoreOperationRepository(database);
    let gracefulExit = false;
    const dependencies = {
      database,
      operations,
      lifecycleStore,
      lifecycleBaton: baton,
      lifecyclePair: pair,
      layout: { generationsRoot },
      migrationsDir: defaultMigrationsDir,
      installationId: payload.launcherControl.installationId,
      controlCenterPort: payload.launcherControl.controlCenterPort,
      dataDir: pair.dataDir,
      sqliteBusyTimeoutMs: 5_000,
      sessions,
      sessionBootstrap: new WebSessionBootstrap('installation-secret', 60_000),
      admissionGate: new ApplicationAdmissionGate(),
      drainOwnerWrites: () => Promise.resolve(),
      resumeOwnerWrites: () => {},
      scheduleGracefulExit: () => {
        gracefulExit = true;
      },
      cryptoPolicy: options.cryptoPolicy,
      readModelPublication: options.readModelPublication ?? baselineReadModelPublication,
    };
    const makeCoordinator = (overrides: { readonly operations?: PortableRestoreOperationStore; readonly sessions?: WebSessions } = {}) =>
      new PortableArchiveRestoreCoordinator({ ...dependencies, ...overrides });
    let databaseClosed = false;
    let batonReleased = false;
    let rootRemoved = false;
    return {
      archivePath: join(installationRoot, 'restore.sappa'),
      baton,
      controlRoot,
      coordinator: makeCoordinator(),
      database,
      generationsRoot,
      installationRoot,
      lifecycleStore,
      makeCoordinator,
      operations,
      operationsRoot,
      pair,
      sessions,
      storePath,
      userId,
      gracefulExit: () => gracefulExit,
      cleanup: () => {
        runAllCleanups('portable restore fixture cleanup failed', [
          () => {
            if (databaseClosed) return;
            if (database.isOpen) database.close();
            databaseClosed = true;
          },
          () => {
            if (batonReleased) return;
            baton.release();
            batonReleased = true;
          },
          () => {
            if (rootRemoved) return;
            restoreWindowsWritableTree(installationRoot);
            rmSync(installationRoot, { recursive: true, force: true });
            rootRemoved = true;
          },
        ]);
      },
    };
  } catch (error) {
    cleanupAndRethrow(error, 'portable restore fixture initialization and cleanup failed', [
      () => {
        if (acquiredDatabase?.isOpen) acquiredDatabase.close();
      },
      () => acquiredBaton?.release(),
      () => {
        restoreWindowsWritableTree(installationRoot);
        rmSync(installationRoot, { recursive: true, force: true });
      },
    ]);
  }
}
