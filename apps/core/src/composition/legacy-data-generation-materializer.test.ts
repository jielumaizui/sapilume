import { ArtifactMaterializationRetirementPending } from './artifact-materialization-retirement.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { resolveInstallLayout } from './install-layout.js';
import {
  BaselineDataPreparation,
  finishBaselinePreparationScope,
  pendingBaselineMaterializationRetirements,
} from './installation-lifecycle-baseline-preparation.js';
import { acquireBaselineLegacyLockPair, derivedUuid } from './installation-lifecycle-baseline-support.js';
import { InstallationLifecyclePayloadSchema } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { LegacyAdoptionFenced } from './legacy-adoption-fence.js';
import { bindLegacyDataGeneration, materializeLegacyDataGeneration } from './legacy-data-generation-materializer.js';
import { retireLegacyDataPreparation } from './legacy-data-preparation-retirement.js';
import { classifyLegacyInstallationRoot } from './legacy-installation-snapshot.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { defaultMigrationsDir } from './paths.js';
import { startCore } from './root.js';

// Keep every real N-API call; only make the exact fault boundary replaceable in tests.
vi.mock('@sapilume/agent-connector-bridge/secure-native-files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sapilume/agent-connector-bridge/secure-native-files')>();
  const port = Object.create(null) as typeof actual.secureNativeFiles;
  for (const name of Object.getOwnPropertyNames(actual.secureNativeFiles)) {
    Object.defineProperty(port, name, { ...Object.getOwnPropertyDescriptor(actual.secureNativeFiles, name), configurable: true, writable: true });
  }
  return { ...actual, secureNativeFiles: port };
});

const roots: string[] = [];
const locks: Array<{ release(): void }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  productionResourceCleanupPolicy.run(
    'baseline fixture locks failed',
    locks
      .splice(0)
      .reverse()
      .map((lock) => () => lock.release()),
  );
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

function legacyMaterializationFixture(coLocated = false) {
  const legacyRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-legacy-data-'), roots);
  chmodSync(legacyRoot, 0o700);
  const source = openDatabase(join(legacyRoot, 'sapilume.db'), 5_000);
  const installationId = randomUUID();
  try {
    runMigrations(source, defaultMigrationsDir);
    source.run('UPDATE sl_schema_metadata SET restore_epoch = 5 WHERE metadata_id = 1');
    source.run('INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, 43123, 1)', installationId);
  } finally {
    source.close();
  }
  chmodSync(join(legacyRoot, 'sapilume.db'), 0o600);
  const installationRoot = coLocated ? legacyRoot : createInstallationFixtureRoot(join(tmpdir(), 'sapilume-e-data-'), roots);
  chmodSync(installationRoot, 0o700);
  const snapshot = classifyLegacyInstallationRoot(legacyRoot)!;
  const operationId = randomUUID();
  const dataGenerationId = derivedUuid(operationId, 'data');
  const activePairBindingId = createHash('sha256').update(`sapilume-baseline/binding\0${operationId}`, 'utf8').digest('hex');
  const legacy = acquireBaselineLegacyLockPair(legacyRoot);
  locks.push(legacy.core, legacy.installer);
  const control = acquireInstallationLifecycleLock(
    join(installationRoot, 'control'),
    'INSTALLER',
    nativeLockDurability,
    coLocated ? legacy.core.arbitration : undefined,
  );
  locks.push(control);
  const store = new InstallationLifecycleStore(join(control.dataDir, 'installation-lifecycle.json'));
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const base = lifecyclePayloadFixture(installationRoot, 'RETAINED', { platform, arch: process.arch === 'x64' ? 'x64' : 'arm64' });
  store.create(
    InstallationLifecyclePayloadSchema.parse({
      ...base,
      launcherControl: {
        ...base.launcherControl,
        installationId,
        controlCenterPort: 43123,
        installationState: { mode: 'LIFECYCLE_PREPARING', activePair: null, retainedDataGeneration: null },
        operationControl: { operationId, kindToken: 'BASELINE_ADOPT', status: 'RUNNING', updatedAtMs: 1 },
      },
      coordinatorPayload: {
        ...base.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'BASELINE_ADOPT',
          phasePayload: {
            schema: 'BASELINE_ADOPT_PHASE_V1',
            phase: 'PREPARING',
            baseStoreRevision: 0,
            operationArtifact: null,
            targetPairRef: null,
            activationReceipt: null,
          },
        },
      },
    }),
    control,
  );
  return {
    snapshot,
    installationRoot,
    installationId,
    dataGenerationId,
    activePairBindingId,
    store,
    control,
    legacy,
    legacyRoot,
    preparation: new BaselineDataPreparation(store, operationId, control, legacy),
  };
}

function materializationInput(fixture: ReturnType<typeof legacyMaterializationFixture>) {
  return {
    generationsRoot: join(fixture.installationRoot, 'generations'),
    legacyDatabase: fixture.snapshot.database,
    dataGenerationId: fixture.dataGenerationId,
    activePairBindingId: fixture.activePairBindingId,
    installationId: fixture.installationId,
    controlCenterPort: 43123,
    migrationsDir: defaultMigrationsDir,
    platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
    preparation: fixture.preparation,
  };
}

async function interruptBackup(fixture: ReturnType<typeof legacyMaterializationFixture>, complete = false) {
  const primary = new Error('interrupted backup before publication');
  const original = SqliteDatabase.prototype.backup;
  const backup = vi.spyOn(SqliteDatabase.prototype, 'backup').mockImplementationOnce(async function (this: SqliteDatabase, path, ...args) {
    if (complete) await original.call(this, path, ...args);
    else writeFileSync(path, 'partial SQLite payload', { mode: 0o600 });
    throw primary;
  });
  try {
    await expect(materializeLegacyDataGeneration(materializationInput(fixture))).rejects.toBe(primary);
  } finally {
    backup.mockRestore();
  }
  return join(fixture.installationRoot, 'generations', 'data', `staging-${fixture.dataGenerationId}`);
}

function retainHistoricalPreparingFormat(fixture: ReturnType<typeof legacyMaterializationFixture>): void {
  const current = fixture.store.read()!;
  fixture.store.compareAndSwap(current.launcherControl.storeRevision, fixture.control, (value) => {
    const operation = value.coordinatorPayload.currentOperation!;
    if (operation.kind !== 'BASELINE_ADOPT') throw new Error('fixture lost baseline operation');
    const { dataStaging: _oldIntent, ...phasePayload } = operation.phasePayload;
    return {
      ...value,
      launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
      coordinatorPayload: { ...value.coordinatorPayload, currentOperation: { ...operation, phasePayload } },
    };
  });
}

function recordedWindowsWriter(fixture: ReturnType<typeof legacyMaterializationFixture>) {
  const intent = fixture.preparation.read().intent!;
  const writer = { owner: 'BACKUP' as const, pid: 12345, processIdentity: '2026-10-27T10:00:00.1234567Z' };
  const current = fixture.store.read()!;
  fixture.store.compareAndSwap(current.launcherControl.storeRevision, fixture.control, (value) => {
    const operation = value.coordinatorPayload.currentOperation!;
    if (operation.kind !== 'BASELINE_ADOPT') throw new Error('fixture lost baseline operation');
    return {
      ...value,
      launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: {
          ...operation,
          phasePayload: {
            ...operation.phasePayload,
            dataStaging: {
              ...intent,
              writer,
              sourceRootIdentity: { ...intent.sourceRootIdentity, platform: 'win32' },
              parentIdentity: { ...intent.parentIdentity, platform: 'win32' },
              stageIdentity: { ...intent.stageIdentity!, platform: 'win32' },
            },
          },
        },
      },
    };
  });
  return writer;
}

describe('legacy data generation materializer', () => {
  it('backs up and validates before the durable store intent permits DB binding', async () => {
    const { snapshot, installationRoot, installationId, dataGenerationId, activePairBindingId, preparation } = legacyMaterializationFixture();

    const generated = await materializeLegacyDataGeneration({
      generationsRoot: join(installationRoot, 'generations'),
      legacyDatabase: snapshot.database,
      dataGenerationId,
      activePairBindingId,
      installationId,
      controlCenterPort: 43123,
      migrationsDir: defaultMigrationsDir,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      preparation,
    });

    expect(generated.dataDir).toBe(join(installationRoot, 'generations', 'data', dataGenerationId));
    expect(generated.restoreEpoch).toBe(5);
    const resumed = await materializeLegacyDataGeneration({
      generationsRoot: join(installationRoot, 'generations'),
      legacyDatabase: snapshot.database,
      dataGenerationId,
      activePairBindingId,
      installationId,
      controlCenterPort: 43123,
      migrationsDir: defaultMigrationsDir,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      preparation,
    });
    expect(resumed.restoreEpoch).toBe(5);
    let reopened = openDatabase(join(generated.dataDir, 'sapilume.db'), 5_000);
    try {
      expect(reopened.get('SELECT data_generation_id, active_pair_binding_id FROM app_installations')).toEqual({
        data_generation_id: null,
        active_pair_binding_id: null,
      });
    } finally {
      reopened.close();
    }
    bindLegacyDataGeneration({
      dataDir: generated.dataDir,
      dataGenerationId,
      activePairBindingId,
      installationId,
      controlCenterPort: 43123,
    });
    reopened = openDatabase(join(generated.dataDir, 'sapilume.db'), 5_000);
    try {
      expect(reopened.get('SELECT data_generation_id, active_pair_binding_id FROM app_installations')).toEqual({
        data_generation_id: dataGenerationId,
        active_pair_binding_id: activePairBindingId,
      });
    } finally {
      reopened.close();
    }
  });

  it('reclaims a historical empty stage without claiming old contents', async () => {
    const { snapshot, installationRoot, installationId, dataGenerationId, activePairBindingId, preparation } = legacyMaterializationFixture();
    const dataParent = join(installationRoot, 'generations', 'data');
    secureNativeFiles.ensureOwnerOnlyDirectory(dataParent);
    const dataParentIdentity = statSync(dataParent, { bigint: true });
    const stagingLeaf = `staging-${dataGenerationId}`;
    secureNativeFiles.createOwnerOnlyDirectory(dataParent, dataParentIdentity.dev, dataParentIdentity.ino, stagingLeaf);

    const generated = await materializeLegacyDataGeneration({
      generationsRoot: join(installationRoot, 'generations'),
      legacyDatabase: snapshot.database,
      dataGenerationId,
      activePairBindingId,
      installationId,
      controlCenterPort: 43123,
      migrationsDir: defaultMigrationsDir,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      preparation,
    });

    expect(generated.dataDir).toBe(join(dataParent, dataGenerationId));
    expect(generated.restoreEpoch).toBe(5);
  });

  it('preserves an unowned historical nonempty stage before any database copy', async () => {
    const fixture = legacyMaterializationFixture();
    const stage = join(fixture.installationRoot, 'generations', 'data', `staging-${fixture.dataGenerationId}`);
    secureNativeFiles.ensureOwnerOnlyDirectory(stage);
    writeFileSync(join(stage, 'sapilume.db'), 'historical unknown bytes', { mode: 0o600 });
    await expect(materializeLegacyDataGeneration(materializationInput(fixture))).rejects.toThrow('unowned or foreign preparation members remain');
    expect(readFileSync(join(stage, 'sapilume.db'), 'utf8')).toBe('historical unknown bytes');
    expect(fixture.preparation.read().intent?.stageIdentity).toBeNull();
  });

  it.runIf(process.platform === 'darwin').each(['partial', 'complete', 'sidecars'])(
    'rebuilds the exact owned %s stage through SQLite without changing its source or IDs',
    async (mode) => {
      const fixture = legacyMaterializationFixture();
      const sourceBefore = readFileSync(fixture.snapshot.database.path);
      const stage = await interruptBackup(fixture, mode === 'complete');
      if (mode === 'sidecars') {
        for (const suffix of ['-wal', '-shm', '-journal']) writeFileSync(join(stage, `sapilume.db${suffix}`), 'partial', { mode: 0o600 });
      }
      expect(fixture.preparation.read().intent?.stageIdentity).not.toBeNull();
      const generated = await materializeLegacyDataGeneration(materializationInput(fixture));
      expect(generated.dataDir).toBe(join(fixture.installationRoot, 'generations', 'data', fixture.dataGenerationId));
      expect(generated.restoreEpoch).toBe(5);
      expect(existsSync(stage)).toBe(false);
      expect(readFileSync(fixture.snapshot.database.path).equals(sourceBefore)).toBe(true);
    },
  );

  it.runIf(process.platform === 'darwin').each(['foreign-file', 'symlink', 'hardlink'])('retains every member of a stage with %s', async (mode) => {
    const fixture = legacyMaterializationFixture();
    const stage = await interruptBackup(fixture);
    const databasePath = join(stage, 'sapilume.db');
    const content = readFileSync(databasePath);
    if (mode === 'foreign-file') writeFileSync(join(stage, 'notes.txt'), 'foreign', { mode: 0o600 });
    else if (mode === 'symlink') symlinkSync(fixture.snapshot.database.path, join(stage, 'sapilume.db-wal'));
    else linkSync(databasePath, join(stage, 'sapilume.db-shm'));
    await expect(materializeLegacyDataGeneration(materializationInput(fixture))).rejects.toThrow();
    expect(readFileSync(databasePath)).toEqual(content);
    expect(fixture.preparation.read().intent?.stageIdentity).not.toBeNull();
  });

  it.runIf(process.platform === 'darwin')('rejects an exchanged stage identity without deleting either root', async () => {
    const fixture = legacyMaterializationFixture();
    const stage = await interruptBackup(fixture);
    renameSync(stage, `${stage}-moved`);
    mkdirSync(stage, { mode: 0o700 });
    writeFileSync(join(stage, 'sapilume.db'), 'replacement', { mode: 0o600 });
    await expect(materializeLegacyDataGeneration(materializationInput(fixture))).rejects.toThrow(/root identity/u);
    expect(readFileSync(join(stage, 'sapilume.db'), 'utf8')).toBe('replacement');
    expect(existsSync(`${stage}-moved`)).toBe(true);
  });

  it.runIf(process.platform === 'darwin')('keeps the durable stage on an unlink failure and retries through the same owner', async () => {
    const fixture = legacyMaterializationFixture();
    const stage = await interruptBackup(fixture);
    const failure = new Error('native unlink refused');
    const unlink = vi.spyOn(secureNativeFiles, 'removeOwnerOnlyRegularFile').mockImplementationOnce(() => {
      throw failure;
    });
    await expect(materializeLegacyDataGeneration(materializationInput(fixture))).rejects.toBe(failure);
    unlink.mockRestore();
    expect(existsSync(join(stage, 'sapilume.db'))).toBe(true);
    expect((await materializeLegacyDataGeneration(materializationInput(fixture))).restoreEpoch).toBe(5);
  });

  it.runIf(process.platform === 'darwin').each(['discard-cas', 'unlink-after', 'clear-cas'])(
    'resumes exact DISCARD retirement after %s fails without changing operation identities',
    async (boundary) => {
      const fixture = legacyMaterializationFixture();
      const stage = await interruptBackup(fixture);
      const failure = new Error(`retirement ${boundary} interrupted`);
      const replace = fixture.preparation.replace.bind(fixture.preparation);
      const cas = vi.spyOn(fixture.preparation, 'replace').mockImplementation((expected, next) => {
        if ((boundary === 'discard-cas' && next?.disposition === 'DISCARD') || (boundary === 'clear-cas' && next === null)) throw failure;
        replace(expected, next);
      });
      const remove = secureNativeFiles.removeOwnerOnlyRegularFile;
      const unlink = vi.spyOn(secureNativeFiles, 'removeOwnerOnlyRegularFile').mockImplementation((...args) => {
        remove(...args);
        if (boundary === 'unlink-after') throw failure;
      });
      const retire = () => retireLegacyDataPreparation({ ...materializationInput(fixture), legacyRoot: fixture.legacyRoot });
      expect(retire).toThrow(failure);
      expect(fixture.preparation.read().intent?.disposition).toBe(boundary === 'discard-cas' ? 'BUILD' : 'DISCARD');
      if (boundary === 'discard-cas') expect(existsSync(join(stage, 'sapilume.db'))).toBe(true);
      cas.mockRestore();
      unlink.mockRestore();
      retire();
      expect(fixture.preparation.read().intent).toBeNull();
      expect(existsSync(stage)).toBe(false);
      expect((await materializeLegacyDataGeneration(materializationInput(fixture))).dataDir).toBe(
        join(fixture.installationRoot, 'generations', 'data', fixture.dataGenerationId),
      );
    },
  );

  it('rebuilds a validated historical unbound destination from current source data under the same operation', async () => {
    const fixture = legacyMaterializationFixture();
    const first = await materializeLegacyDataGeneration(materializationInput(fixture));
    // Write the supported pre-intent PREPARING representation without inventing ownership of the old stage.
    retainHistoricalPreparingFormat(fixture);
    const writer = openDatabase(fixture.snapshot.database.path, 5_000);
    try {
      writer.run('INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)', 'historical-new-data', 'preserve', 1);
    } finally {
      writer.close();
    }
    const currentSource = classifyLegacyInstallationRoot(fixture.legacyRoot)!.database;
    const second = await materializeLegacyDataGeneration({ ...materializationInput(fixture), legacyDatabase: currentSource });
    expect(second.dataDir).toBe(first.dataDir);
    const database = openDatabase(join(second.dataDir, 'sapilume.db'), 5_000);
    try {
      expect(database.get('SELECT value FROM app_settings WHERE key = ?', 'historical-new-data')).toEqual({ value: 'preserve' });
    } finally {
      database.close();
    }
    expect(fixture.preparation.read().intent?.disposition).toBe('BUILD');
    expect(fixture.preparation.read().intent).not.toHaveProperty('publishedIdentity');
  });

  it.each(['root', 'database'])('does not claim a historical %s exchanged after DB validation', async (kind) => {
    const fixture = legacyMaterializationFixture();
    const first = await materializeLegacyDataGeneration(materializationInput(fixture));
    retainHistoricalPreparingFormat(fixture);
    const read = fixture.preparation.read.bind(fixture.preparation);
    let reads = 0;
    const observe = vi.spyOn(fixture.preparation, 'read').mockImplementation(() => {
      const state = read();
      if (++reads === 2) {
        if (kind === 'root') {
          renameSync(first.dataDir, `${first.dataDir}-original`);
          mkdirSync(first.dataDir, { mode: 0o700 });
        } else renameSync(join(first.dataDir, 'sapilume.db'), join(fixture.installationRoot, 'original.db'));
        writeFileSync(join(first.dataDir, 'sapilume.db'), 'unknown replacement', { mode: 0o600 });
      }
      return state;
    });
    await expect(materializeLegacyDataGeneration(materializationInput(fixture))).rejects.toThrow('historical candidate identity changed during validation');
    observe.mockRestore();
    expect(readFileSync(join(first.dataDir, 'sapilume.db'), 'utf8')).toBe('unknown replacement');
    expect(fixture.preparation.read().intent).toBeNull();
  });

  it.runIf(process.platform === 'darwin')('rejects a replaced source before writer settlement or source SQLite access', async () => {
    const fixture = legacyMaterializationFixture();
    await interruptBackup(fixture);
    const sourcePath = fixture.snapshot.database.path;
    renameSync(sourcePath, `${sourcePath}-original`);
    writeFileSync(sourcePath, 'unknown source', { mode: 0o644 });
    const before = readFileSync(sourcePath);
    expect(() => fixture.preparation.settlePreviousWriter(fixture.legacyRoot)).toThrow('source identity changed before settlement');
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(statSync(sourcePath).mode & 0o7777).toBe(0o644);
    expect(fixture.preparation.read().intent?.sourceDatabase).toMatchObject({ inodeDecimal: fixture.snapshot.database.inodeDecimal });
  });

  it('retains all three real locks and the source until the child and adapter close before recovery', async () => {
    const fixture = legacyMaterializationFixture();
    const source = openDatabase(fixture.snapshot.database.path, 5_000);
    let settle!: () => void;
    const childSettlement = new Promise<void>((resolve) => {
      settle = resolve;
    });
    fixture.preparation.retainRetirement({ database: source, childSettlement });
    let closeArtifact!: () => void;
    const artifact = new ArtifactMaterializationRetirementPending(
      new Promise<void>((resolve) => {
        closeArtifact = resolve;
      }),
      new Error('runtime child not closed'),
    );
    const primary = new AggregateError([new Error('backup child has not closed'), artifact], 'preparation resources pending');
    const recover = vi.fn(() => {
      expect(source.isOpen).toBe(false);
      expect(fixture.control.isHeld()).toBe(false);
      expect(fixture.legacy.core.isHeld()).toBe(false);
      expect(fixture.legacy.installer.isHeld()).toBe(false);
    });
    let thrown: unknown;
    try {
      await finishBaselinePreparationScope({
        failure: { error: primary },
        preparation: fixture.preparation,
        canRecover: true,
        locks: [fixture.control, fixture.legacy.installer, fixture.legacy.core],
        layout: resolveInstallLayout({}, fixture.legacyRoot),
        operationId: null,
        recovery: {
          permissionSnapshot: null,
          restoreLegacyDatabaseMode: recover,
          launcher: { readInstalledDefinition: () => 'foreign' } as never,
          oldDescriptor: {} as never,
          oldDefinition: 'expected',
        },
      });
    } catch (error) {
      thrown = error;
    }
    const pending = pendingBaselineMaterializationRetirements(thrown);
    expect(pending.inspectionIncomplete).toBe(false);
    expect(pending.retirements).toHaveLength(1);
    expect((thrown as AggregateError).errors[0]).toBe(primary);
    expect(source.isOpen).toBe(true);
    expect(recover).not.toHaveBeenCalled();
    expect([fixture.control, fixture.legacy.core, fixture.legacy.installer].every((lock) => lock.isHeld())).toBe(true);
    settle();
    await childSettlement;
    await Promise.resolve();
    expect(recover).not.toHaveBeenCalled();
    expect([fixture.control, fixture.legacy.core, fixture.legacy.installer].every((lock) => lock.isHeld())).toBe(true);
    closeArtifact();
    await pending.retirements[0]!.retirement;
    expect(recover).toHaveBeenCalledOnce();
    for (const lock of [fixture.control, fixture.legacy.core, fixture.legacy.installer]) locks.splice(locks.indexOf(lock), 1);
  });

  it('captures and closes its actual database even when Store access fails without releasing recovery locks', async () => {
    const fixture = legacyMaterializationFixture();
    const source = openDatabase(fixture.snapshot.database.path, 5_000);
    const primary = new Error('Store unavailable during resource retirement');
    const read = vi.spyOn(fixture.store, 'read').mockImplementation(() => {
      throw primary;
    });
    expect(() => fixture.preparation.retainRetirement({ database: source, childSettlement: null })).not.toThrow();
    expect(fixture.preparation.hasRetainedResource).toBe(true);
    await expect(fixture.preparation.closeRetainedResource()).rejects.toBe(primary);
    expect(source.isOpen).toBe(false);
    expect(fixture.preparation.hasRetainedResource).toBe(true);
    expect([fixture.control, fixture.legacy.core, fixture.legacy.installer].every((lock) => lock.isHeld())).toBe(true);
    read.mockRestore();
  });

  it.runIf(process.platform === 'darwin').each(['alive', 'unknown', 'dead', 'reused'])(
    'decides a recorded writer using one mocked Windows identity observation: %s',
    async (condition) => {
      const fixture = legacyMaterializationFixture();
      await interruptBackup(fixture);
      const writer = recordedWindowsWriter(fixture);
      const unknown = new Error('native identity query unavailable');
      const observe = vi.spyOn(secureNativeFiles, 'windowsProcessIdentity').mockImplementation(() => {
        if (condition === 'unknown') throw unknown;
        return condition === 'alive' ? writer.processIdentity : condition === 'reused' ? '2026-10-27T10:01:00.1234567Z' : null;
      });
      if (condition === 'alive') expect(() => fixture.preparation.settlePreviousWriter(fixture.legacyRoot)).toThrow('writer is still alive');
      else if (condition === 'unknown') expect(() => fixture.preparation.settlePreviousWriter(fixture.legacyRoot)).toThrow(unknown);
      else fixture.preparation.settlePreviousWriter(fixture.legacyRoot);
      expect(observe).toHaveBeenCalledExactlyOnceWith(writer.pid);
      expect(fixture.preparation.read().intent?.writer).toEqual(condition === 'alive' || condition === 'unknown' ? writer : null);
    },
  );

  it.runIf(process.platform === 'darwin')('fences actual legacy Core startup after its lock and before touching a recorded writer source', async () => {
    const fixture = legacyMaterializationFixture(true);
    await interruptBackup(fixture);
    const writer = recordedWindowsWriter(fixture);
    fixture.legacy.core.release();
    locks.splice(locks.indexOf(fixture.legacy.core), 1);
    const sourceBefore = readFileSync(fixture.snapshot.database.path);
    const before = fixture.store.read();
    await expect(
      startCore({
        ...ISOLATED_AGENT_PROBES,
        dataDir: fixture.legacyRoot,
        platform: new FakePlatformAdapter(fixture.legacyRoot),
        port: 43123,
        autoOpen: false,
      }),
    ).rejects.toBeInstanceOf(LegacyAdoptionFenced);
    expect(readFileSync(fixture.snapshot.database.path).equals(sourceBefore)).toBe(true);
    expect(existsSync(join(fixture.legacyRoot, 'logs'))).toBe(false);
    expect(fixture.store.read()).toEqual(before);
    expect(before?.coordinatorPayload.currentOperation?.phasePayload).toMatchObject({ dataStaging: { writer } });
  });
});
