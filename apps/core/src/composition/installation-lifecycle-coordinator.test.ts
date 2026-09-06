import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecycleTestMaterializer as materializer } from '../test-support/lifecycle-install-materializer-fixture.js';
import { CompletingLifecycleService, SecondaryLifecycleEffectOwner, TestLifecycleEffectOwner } from '../test-support/lifecycle-native-fixtures.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import { resolveInstallLayout, stableCoreServiceDescriptor } from './install-layout.js';
import type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import { InstallationLifecycleDeleteData } from './installation-lifecycle-delete-data.js';
import { InstallationLifecycleInstallRollback } from './installation-lifecycle-install-rollback.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { runArtifactDeletionWithProgress } from './lifecycle-artifact-deletion-progress.js';
import { type LifecycleExternalEffect, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { defaultMigrationsDir } from './paths.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';

const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'installation lifecycle coordinator fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

const digest = (value: string): string => createHash('sha256').update(Buffer.from(value)).digest('hex');

/** Host-faithful lifecycle identity: tests must describe the platform they actually run on. */
const HOST_PLATFORM: 'darwin' | 'win32' = process.platform === 'win32' ? 'win32' : 'darwin';

/**
 * POSIX assertions keep their exact mode values. Windows represents only the
 * owner-write bit in stat mode, so every writable chmod profile collapses to
 * the exact host value 0o666 there.
 */
const expectedMode = (posix: number): number => (process.platform === 'win32' ? 0o666 : posix);

class FailingLifecycleEffectOwner extends TestLifecycleEffectOwner {
  private failed = false;
  override apply(expected: LifecycleExternalEffect): Promise<void> {
    if (!this.failed) {
      this.failed = true;
      return Promise.reject(new Error('simulated native effect crash'));
    }
    return super.apply(expected);
  }
}

class ArmedInstallEffectOwner extends TestLifecycleEffectOwner {
  private failNextApply = false;

  armFailure(): void {
    this.failNextApply = true;
  }

  override apply(expected: LifecycleExternalEffect): Promise<void> {
    if (this.failNextApply) {
      this.failNextApply = false;
      return Promise.reject(new Error('simulated reinstall effect crash'));
    }
    return super.apply(expected);
  }
}

class ArmedInstallCredentialStore extends InMemorySecureCredentialStore {
  private failCreateAt: number | null = null;
  private armedCreateIndex = 0;

  armFailure(index: number): void {
    this.failCreateAt = index;
    this.armedCreateIndex = 0;
  }

  override create(service: string, account: string, secret: string): Promise<void> {
    if (this.failCreateAt !== null) {
      const index = this.armedCreateIndex;
      this.armedCreateIndex += 1;
      if (index === this.failCreateAt) {
        this.failCreateAt = null;
        return Promise.reject(new Error(`simulated reinstall credential ${index} crash`));
      }
    }
    return super.create(service, account, secret);
  }
}

class RetirementDriftLifecycleEffectOwner extends FailingLifecycleEffectOwner {
  private driftInjected = false;

  constructor(
    objectRef: string,
    private readonly lifecycleStorePath: string,
  ) {
    super(objectRef);
  }

  override query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    const phase = new InstallationLifecycleStore(this.lifecycleStorePath).read()?.coordinatorPayload.currentOperation?.phasePayload.phase;
    if (!this.driftInjected && phase === 'LEGACY_RETIRING') {
      this.driftInjected = true;
      return Promise.resolve(null);
    }
    return super.query(objectRef);
  }
}

class FailingStableUnloadService extends CompletingLifecycleService {
  private failedStableUnload = false;
  override unload(descriptor?: CoreServiceDescriptor): Promise<void> {
    if (!this.failedStableUnload && descriptor?.programArguments.some((value) => value.includes('stable-launcher')) === true) {
      this.failedStableUnload = true;
      return Promise.reject(new Error('simulated supervisor crash after target attestation'));
    }
    return super.unload();
  }
}

class BootstrapRequiredLifecycleService extends CompletingLifecycleService {
  private unloaded = false;

  override install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.unloaded = false;
    this.seedInstalled(descriptor);
    return Promise.resolve();
  }

  override async kickstart(): Promise<void> {
    if (this.unloaded) throw new Error('test service must be bootstrapped after unload');
    await super.kickstart();
  }

  override async unload(): Promise<void> {
    this.unloaded = true;
    await super.unload();
  }
}

class DefinitionPresentWithoutRegistrationService extends CompletingLifecycleService {
  installCalls = 0;
  kickstartCalls = 0;

  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.installCalls += 1;
    if (this.installCalls === 1) {
      this.seedInstalled(descriptor);
      await this.unload();
      throw new Error('simulated bootstrap failure after definition write');
    }
    await super.install(descriptor);
  }

  override async kickstart(): Promise<void> {
    this.kickstartCalls += 1;
    throw new Error('registration-absent recovery must bootstrap instead of kickstart');
  }
}

class FailOnceCredentialDeleteStore extends InMemorySecureCredentialStore {
  private failed = false;
  override delete(service: string, account: string): Promise<void> {
    if (!this.failed) {
      this.failed = true;
      return Promise.reject(new Error('simulated credential cleanup crash'));
    }
    return super.delete(service, account);
  }
}

class CrashAfterServiceRemoval extends CompletingLifecycleService {
  private failed = false;
  override async uninstall(_descriptor?: CoreServiceDescriptor): Promise<void> {
    await super.uninstall();
    if (!this.failed) {
      this.failed = true;
      throw new Error('simulated crash after service removal');
    }
  }
}

class HardCrashLifecycleService extends CompletingLifecycleService {
  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.seedInstalled(descriptor);
    const baton = acquireInstallationLifecycleLock(join(this.root, 'control'), 'CORE', nativeLockDurability);
    try {
      const store = new InstallationLifecycleStore(this.storePath);
      const beforeIntent = store.read()!;
      const attemptId = randomUUID();
      const withIntent = store.compareAndSwap(beforeIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'WRITE_TARGET_INTENT',
          nowMs: 10,
          attemptId,
        }),
      }));
      store.compareAndSwap(withIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'HANDLE_TARGET_HARD_CRASH',
          nowMs: 11,
        }),
      }));
    } finally {
      baton.release();
    }
  }
}

class BaselineHardCrashLifecycleService extends CompletingLifecycleService {
  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    if (!descriptor.programArguments.some((value) => value.includes('stable-launcher'))) {
      this.seedInstalled(descriptor);
      return;
    }
    this.seedInstalled(descriptor);
    setTimeout(() => {
      this.crashTarget();
    }, 0);
  }

  private crashTarget(): void {
    const baton = acquireInstallationLifecycleLock(join(this.root, 'control'), 'CORE', nativeLockDurability);
    try {
      const store = new InstallationLifecycleStore(this.storePath);
      const beforeIntent = store.read()!;
      const attemptId = randomUUID();
      const withIntent = store.compareAndSwap(beforeIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'WRITE_TARGET_INTENT',
          nowMs: 10,
          attemptId,
        }),
      }));
      store.compareAndSwap(withIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'HANDLE_TARGET_HARD_CRASH',
          nowMs: 11,
        }),
      }));
    } finally {
      baton.release();
    }
  }
}

describe('installation lifecycle coordinator', () => {
  it('rejects a nonempty fresh root before creating lifecycle control or native effects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-foreign-root-'));
    roots.push(root);
    writeFileSync(join(root, 'foreign.txt'), 'keep\n', { mode: 0o600 });
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const effect = new TestLifecycleEffectOwner();
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: new CompletingLifecycleService(root, layout.lifecycleStorePath),
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([effect]),
      controlCenterPort: 43119,
    });

    await expect(coordinator.install()).rejects.toThrow('fresh installation root is not empty');
    expect(readFileSync(join(root, 'foreign.txt'), 'utf8')).toBe('keep\n');
    expect(existsSync(layout.controlRoot)).toBe(false);
    expect(await effect.query('/isolated/codex/plugin')).toBeNull();
  });

  it('restarts the exact legacy service when a pre-switch baseline check fails after unload', async () => {
    const container = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-baseline-preflight-'));
    roots.push(container);
    const root = join(container, 'data');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o755);
    mkdirSync(join(root, 'logs'), { mode: 0o755 });
    const layout = resolveInstallLayout({ HOME: join(container, 'home') }, root);
    const installationId = randomUUID();
    const databasePath = join(root, 'sapilume.db');
    const database = openDatabase(databasePath, 5_000);
    let legacyWal = Buffer.alloc(0);
    let legacyShm = Buffer.alloc(0);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.run('INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, 43119, 1)', installationId);
      legacyWal = readFileSync(`${databasePath}-wal`);
      legacyShm = readFileSync(`${databasePath}-shm`);
    } finally {
      database.close();
    }
    writeFileSync(`${databasePath}-wal`, legacyWal, { mode: 0o644 });
    writeFileSync(`${databasePath}-shm`, legacyShm, { mode: 0o644 });
    chmodSync(databasePath, 0o644);
    const account = legacyBootstrapCredentialAccount(realpathSync.native(root));
    const refs = [
      { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
      { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
    ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
    writeFileSync(join(root, 'installation.identity.json'), JSON.stringify({ schemaVersion: 1, installationId, credentialAccounts: refs }), {
      mode: 0o600,
    });
    const service = new BootstrapRequiredLifecycleService(root, layout.lifecycleStorePath);
    const legacyDescriptor = {
      programArguments: [layout.nodePath, layout.coreMainPath, 'serve', '--data-dir', layout.dataDir],
      environment: {},
      stdoutPath: join(layout.dataDir, 'logs', 'core.stdout.log'),
      stderrPath: join(layout.dataDir, 'logs', 'core.stderr.log'),
    };
    service.seedInstalled(legacyDescriptor);
    const legacyEffect = new TestLifecycleEffectOwner('/legacy/codex/plugin');
    await legacyEffect.seed();
    writeFileSync(
      join(root, 'external-change-inventory.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: 1,
        entries: [
          { kind: 'codex-plugin', objectRef: '/foreign/codex/plugin', action: 'installed', revertAction: 'remove' },
          { kind: 'core-launch-agent', objectRef: service.definitionPath, action: 'installed', revertAction: 'remove' },
        ],
      }),
      { mode: 0o600 },
    );
    const credentials = new InMemorySecureCredentialStore();
    await Promise.all(refs.map((ref) => credentials.create(ref.service, ref.account, 'b'.repeat(32))));
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      legacyExternalEffects: new LifecycleExternalEffectRegistry([legacyEffect]),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner('/managed/codex/plugin')]),
      migrationsDir: defaultMigrationsDir,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });

    await expect(coordinator.adoptLegacy()).rejects.toThrow('legacy journal denominator differs from canonical native owners');
    expect(service.readInstalledDefinition()).toBe(service.renderDefinition(legacyDescriptor));
    expect(await service.isLoaded()).toBe(true);
    expect(statSync(root).mode & 0o7777).toBe(expectedMode(0o755));
    expect(statSync(join(root, 'logs')).mode & 0o7777).toBe(expectedMode(0o755));
    expect(statSync(databasePath).mode & 0o7777).toBe(expectedMode(0o644));
    const recoveredDatabase = openDatabase(databasePath, 5_000);
    try {
      expect(recoveredDatabase.pragmaValue<string>('journal_mode')).toBe('wal');
      expect(recoveredDatabase.pragmaValue<string>('quick_check')).toBe('ok');
    } finally {
      recoveredDatabase.close();
    }
  });

  it('restores the exact legacy owners after an unacknowledged baseline target hard crash', async () => {
    const container = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-baseline-rollback-'));
    roots.push(container);
    const root = join(container, 'data');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const layout = resolveInstallLayout({ HOME: join(container, 'home') }, root);
    const installationId = randomUUID();
    const database = openDatabase(join(root, 'sapilume.db'), 5_000);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.run('INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, 43119, 1)', installationId);
    } finally {
      database.close();
    }
    chmodSync(join(root, 'sapilume.db'), 0o600);
    const account = legacyBootstrapCredentialAccount(realpathSync.native(root));
    const refs = [
      { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
      { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
    ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
    const identity = JSON.stringify({ schemaVersion: 1, installationId, credentialAccounts: refs });
    writeFileSync(join(root, 'installation.identity.json'), identity, { mode: 0o600 });
    const service = new BaselineHardCrashLifecycleService(root, layout.lifecycleStorePath);
    const legacyDescriptor = {
      programArguments: [layout.nodePath, layout.coreMainPath, 'serve', '--data-dir', layout.dataDir],
      environment: {},
      stdoutPath: join(layout.dataDir, 'logs', 'core.stdout.log'),
      stderrPath: join(layout.dataDir, 'logs', 'core.stderr.log'),
    };
    service.seedInstalled(legacyDescriptor);
    const legacyEffect = new TestLifecycleEffectOwner('/legacy/codex/plugin');
    await legacyEffect.seed();
    const inventory = JSON.stringify({
      version: 1,
      updatedAtMs: 1,
      entries: [
        { kind: 'codex-plugin', objectRef: '/legacy/codex/plugin', action: 'installed', revertAction: 'remove' },
        { kind: 'core-launch-agent', objectRef: service.definitionPath, action: 'installed', revertAction: 'remove' },
      ],
    });
    writeFileSync(join(root, 'external-change-inventory.json'), inventory, { mode: 0o600 });
    const credentials = new InMemorySecureCredentialStore();
    await Promise.all(refs.map((ref) => credentials.create(ref.service, ref.account, 'b'.repeat(32))));
    const managedEffect = new TestLifecycleEffectOwner('/managed/codex/plugin');
    const secondaryManagedEffect = new SecondaryLifecycleEffectOwner();
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      legacyExternalEffects: new LifecycleExternalEffectRegistry([legacyEffect]),
      externalEffects: new LifecycleExternalEffectRegistry([managedEffect, secondaryManagedEffect]),
      migrationsDir: defaultMigrationsDir,
      controlCenterPort: 43119,
      terminalTimeoutMs: 50,
      terminalPollIntervalMs: 1,
    });

    await expect(coordinator.adoptLegacy()).rejects.toThrow('bounded native transition timed out');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.launcherControl.operationalHealth).toBe('REPAIR_REQUIRED');
    await coordinator.adoptLegacy();

    expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()).toBeNull();
    expect(service.readInstalledDefinition()).toBe(service.renderDefinition(legacyDescriptor));
    expect(await legacyEffect.query('/legacy/codex/plugin')).not.toBeNull();
    expect(await managedEffect.query('/managed/codex/plugin')).toBeNull();
    expect(await secondaryManagedEffect.query('/managed/claude/settings.json')).toBeNull();
    expect(readFileSync(join(root, 'installation.identity.json'), 'utf8')).toBe(identity);
    expect(readFileSync(join(root, 'external-change-inventory.json'), 'utf8')).toBe(inventory);
    expect(existsSync(layout.managedOutputRoot)).toBe(false);
    expect(existsSync(layout.stableRuntimeRoot)).toBe(false);
    expect(existsSync(layout.stableLauncherPath)).toBe(false);
    expect(existsSync(layout.externalAssetsRoot)).toBe(false);
  });

  it('rolls a fresh target hard crash back through its exact cleanup artifact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-fresh-rollback-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new HardCrashLifecycleService(root, layout.lifecycleStorePath);
    const credentials = new InMemorySecureCredentialStore();
    const effect = new TestLifecycleEffectOwner();
    const externalEffects = new LifecycleExternalEffectRegistry([effect]);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });

    await expect(coordinator.install()).rejects.toThrow('INSTALLATION_LIFECYCLE_ACTIVATION_DID_NOT_COMPLETE');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (interrupted.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test target pair absent');
    const pair = interrupted.launcherControl.installationState.activePair;
    const credentialRefs = interrupted.coordinatorPayload.credentialRefs;
    expect(interrupted.launcherControl.operationalHealth).toBe('REPAIR_REQUIRED');

    const executableInventory = developmentExecutableContract({
      platform: pair.platform,
      arch: pair.arch,
      files: walkArtifactFilesV1({
        root: pair.executableRoot,
        invalid: (detail) => new Error(detail),
        executablePaths: developmentExecutablePaths(),
      }),
    });
    const firstExecutable = (executableInventory.inventory['files'] as Array<{ path: string }>)[0]!;
    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      expect(() =>
        runArtifactDeletionWithProgress({
          store,
          current: interrupted,
          baton,
          kind: 'INSTALL',
          objectRef: pair.executableRoot,
          inventoryBytes: executableInventory.inventoryBytes,
          remove: (progress) => {
            rmSync(join(pair.executableRoot, ...firstExecutable.path.split('/')));
            progress.checkpoint(1);
            throw new Error('simulated executable deletion crash');
          },
        }),
      ).toThrow('simulated executable deletion crash');
    } finally {
      baton.release();
    }
    const deletionInterrupted = store.read()!;
    expect(deletionInterrupted.coordinatorPayload.currentOperation?.kind).toBe('INSTALL');
    if (deletionInterrupted.coordinatorPayload.currentOperation?.kind !== 'INSTALL') throw new Error('install operation disappeared');
    expect(deletionInterrupted.coordinatorPayload.currentOperation.phasePayload.artifactDeletionProgress?.items).toContainEqual({
      objectRef: pair.executableRoot,
      inventorySha256: createHash('sha256').update(executableInventory.inventoryBytes).digest('hex'),
      nextOrdinal: 1,
    });

    await new InstallationLifecycleInstallRollback(layout, {
      launcher: service,
      credentials,
      externalEffects,
    }).execute();

    expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()).toBeNull();
    expect(service.readInstalledDefinition()).toBeNull();
    expect(await effect.query('/isolated/codex/plugin')).toBeNull();
    for (const ref of credentialRefs) expect(await credentials.read(ref.service, ref.account)).toBeNull();
    expect(existsSync(pair.executableRoot)).toBe(false);
    expect(existsSync(pair.dataDir)).toBe(false);
    expect(existsSync(layout.stableRuntimeRoot)).toBe(false);
    expect(existsSync(layout.stableLauncherPath)).toBe(false);
    expect(existsSync(layout.externalAssetsRoot)).toBe(false);
  });

  it('rolls a retained reinstall hard crash back without deleting retained data or stable control assets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-retained-rollback-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const credentials = new InMemorySecureCredentialStore();
    const effect = new TestLifecycleEffectOwner();
    const externalEffects = new LifecycleExternalEffectRegistry([effect]);
    const installedService = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const first = new InstallationLifecycleCoordinator(layout, {
      launcher: installedService,
      credentials,
      materializer: materializer(layout),
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await first.install();
    await first.uninstallRetainingData();
    const retainedBefore = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (retainedBefore.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_RETAINED') {
      throw new Error('test retained state absent');
    }
    const retained = retainedBefore.launcherControl.installationState;
    const crashingService = new HardCrashLifecycleService(root, layout.lifecycleStorePath);
    const second = new InstallationLifecycleCoordinator(layout, {
      launcher: crashingService,
      credentials,
      materializer: materializer(layout),
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });

    await expect(second.reinstallRetained()).rejects.toThrow('INSTALLATION_LIFECYCLE_ACTIVATION_DID_NOT_COMPLETE');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (interrupted.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test reinstall pair absent');
    const failedExecutable = interrupted.launcherControl.installationState.activePair.executableRoot;
    await new InstallationLifecycleInstallRollback(layout, {
      launcher: crashingService,
      credentials,
      externalEffects,
    }).execute();

    const rolledBack = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(rolledBack.launcherControl.installationState).toEqual(retained);
    expect(rolledBack.coordinatorPayload.currentOperation).toBeNull();
    expect(rolledBack.coordinatorPayload.terminalReceipts.at(-1)?.outcome).toBe('ROLLED_BACK');
    expect(existsSync(retained.retainedDataGeneration.dataDir)).toBe(true);
    expect(existsSync(failedExecutable)).toBe(false);
    expect(existsSync(layout.stableRuntimeRoot)).toBe(true);
    expect(existsSync(layout.stableLauncherPath)).toBe(true);
    expect(existsSync(layout.externalAssetsRoot)).toBe(false);
  });

  it('adopts one exact legacy installation and retires its second owners before opening', async () => {
    const container = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-baseline-'));
    roots.push(container);
    const root = join(container, 'data');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o755);
    mkdirSync(join(root, 'logs'), { mode: 0o755 });
    mkdirSync(join(root, 'control', 'runtime'), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'control', 'runtime', 'platform-diagnostics.jsonl'), '{}\n', { mode: 0o600 });
    const layout = resolveInstallLayout({ HOME: join(container, 'home') }, root);
    const installationId = randomUUID();
    const database = openDatabase(join(root, 'sapilume.db'), 5_000);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.run('INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, 43119, 1)', installationId);
    } finally {
      database.close();
    }
    chmodSync(join(root, 'sapilume.db'), 0o644);
    const account = legacyBootstrapCredentialAccount(realpathSync.native(root));
    const refs = [
      { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
      { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
    ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
    writeFileSync(
      join(root, 'installation.identity.json'),
      JSON.stringify({
        schemaVersion: 1,
        installationId,
        credentialAccounts: refs,
      }),
      { mode: 0o600 },
    );
    const service = new FailingStableUnloadService(root, layout.lifecycleStorePath);
    const legacyDescriptor = {
      programArguments: [layout.nodePath, layout.coreMainPath, 'serve', '--data-dir', layout.dataDir],
      environment: {},
      stdoutPath: join(layout.dataDir, 'logs', 'core.stdout.log'),
      stderrPath: join(layout.dataDir, 'logs', 'core.stderr.log'),
    };
    service.seedInstalled(legacyDescriptor);
    const legacyEffect = new TestLifecycleEffectOwner('/legacy/codex/plugin');
    await legacyEffect.seed();
    writeFileSync(
      join(root, 'external-change-inventory.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: 1,
        entries: [
          { kind: 'codex-plugin', objectRef: '/legacy/codex/plugin', action: 'installed', revertAction: 'remove' },
          { kind: 'core-launch-agent', objectRef: service.definitionPath, action: 'installed', revertAction: 'remove' },
        ],
      }),
      { mode: 0o600 },
    );
    const credentials = new InMemorySecureCredentialStore();
    await Promise.all(refs.map((ref) => credentials.create(ref.service, ref.account, 'b'.repeat(32))));
    const managedEffect = new RetirementDriftLifecycleEffectOwner('/managed/codex/plugin', layout.lifecycleStorePath);
    const secondaryManagedEffect = new SecondaryLifecycleEffectOwner();
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      legacyExternalEffects: new LifecycleExternalEffectRegistry([legacyEffect]),
      externalEffects: new LifecycleExternalEffectRegistry([managedEffect, secondaryManagedEffect]),
      migrationsDir: defaultMigrationsDir,
      controlCenterPort: 43119,
      terminalTimeoutMs: 2_000,
      terminalPollIntervalMs: 1,
    });

    await expect(coordinator.adoptLegacy()).rejects.toThrow('simulated native effect crash');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('BASELINE_ADOPT');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'BASELINE_ADOPT') throw new Error('baseline operation absent');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.phase).toBe('SERVICE_SWITCH_INTENT');
    await expect(coordinator.adoptLegacy()).rejects.toThrow('simulated supervisor crash after target attestation');
    const attested = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(attested.coordinatorPayload.currentOperation?.kind).toBe('BASELINE_ADOPT');
    if (attested.coordinatorPayload.currentOperation?.kind !== 'BASELINE_ADOPT') throw new Error('baseline operation absent');
    expect(attested.coordinatorPayload.currentOperation.phasePayload.phase).toBe('TARGET_ATTESTED');
    await expect(coordinator.adoptLegacy()).rejects.toThrow('managed effects drifted before retirement');
    const retiring = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(retiring.coordinatorPayload.currentOperation?.kind).toBe('BASELINE_ADOPT');
    if (retiring.coordinatorPayload.currentOperation?.kind !== 'BASELINE_ADOPT') throw new Error('baseline operation absent');
    expect(retiring.coordinatorPayload.currentOperation.phasePayload.phase).toBe('LEGACY_RETIRING');
    await coordinator.adoptLegacy();

    const stored = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(stored.launcherControl.installationState.mode).toBe('ACTIVE');
    expect(stored.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(stored.coordinatorPayload.currentOperation).toBeNull();
    expect(stored.coordinatorPayload.terminalReceipts.at(-1)?.summaryCode).toBe('BASELINE_ADOPTED');
    expect(existsSync(join(root, 'installation.identity.json'))).toBe(false);
    expect(existsSync(join(root, 'external-change-inventory.json'))).toBe(false);
    expect(await legacyEffect.query('/legacy/codex/plugin')).toBeNull();
    expect(await managedEffect.query('/managed/codex/plugin')).not.toBeNull();
    expect(await secondaryManagedEffect.query('/managed/claude/settings.json')).not.toBeNull();
    expect(statSync(root).mode & 0o7777).toBe(expectedMode(0o700));
    expect(statSync(join(root, 'logs')).mode & 0o7777).toBe(expectedMode(0o700));
    expect(statSync(join(root, 'sapilume.db')).mode & 0o7777).toBe(expectedMode(0o600));
    expect(readFileSync(join(root, 'control', 'runtime', 'platform-diagnostics.jsonl'), 'utf8')).toBe('{}\n');
  });

  it.each([
    ['retained', 'effect', null],
    ['retained', 'credential-0', 0],
    ['retained', 'credential-1', 1],
    ['fresh', 'effect', null],
    ['fresh', 'credential-0', 0],
    ['fresh', 'credential-1', 1],
  ] as const)('resumes a %s reinstall from QUARANTINE_READY after the %s prefix', async (mode, failureStage, credentialIndex) => {
    const root = mkdtempSync(join(tmpdir(), `sapilume-${mode}-reinstall-quarantine-`));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const credentials = new ArmedInstallCredentialStore();
    const effect = new ArmedInstallEffectOwner();
    const dependencies = {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([effect]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    };
    const coordinator = new InstallationLifecycleCoordinator(layout, dependencies);
    await coordinator.install();
    await coordinator.uninstallRetainingData();
    if (mode === 'fresh') {
      const deletion = coordinator.planDeleteData();
      coordinator.deleteData(deletion.authorizationDigest);
    }
    const source = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(source.launcherControl.installationState.mode).toBe(mode === 'fresh' ? 'UNINSTALLED_DATA_DELETED' : 'UNINSTALLED_DATA_RETAINED');
    const sourceState = source.launcherControl.installationState;

    if (failureStage === 'effect') effect.armFailure();
    else credentials.armFailure(credentialIndex!);
    const reinstall = mode === 'fresh' ? coordinator.reinstallFresh() : coordinator.reinstallRetained();
    await expect(reinstall).rejects.toThrow(
      failureStage === 'effect' ? 'simulated reinstall effect crash' : `simulated reinstall credential ${credentialIndex} crash`,
    );

    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.launcherControl.installationState).toEqual(sourceState);
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('INSTALL');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'INSTALL') throw new Error('interrupted reinstall operation absent');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.phase).toBe('QUARANTINE_READY');
    const targetPairRef = interrupted.coordinatorPayload.currentOperation.phasePayload.targetPairRef;
    expect(targetPairRef).not.toBeNull();
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.sourceStateRef).toEqual({
      storeRevision: source.launcherControl.storeRevision,
      stateSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });

    await new InstallationLifecycleCoordinator(layout, dependencies).resumeInterruptedInstall();

    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.installationState.mode).toBe('ACTIVE');
    if (recovered.launcherControl.installationState.mode !== 'ACTIVE' || targetPairRef === null) throw new Error('reinstall target pair absent');
    expect(recovered.launcherControl.installationState.activePair.pairId).toBe(targetPairRef.pairId);
    expect(recovered.coordinatorPayload.credentialRefs).toHaveLength(2);
    for (const ref of recovered.coordinatorPayload.credentialRefs) {
      await expect(credentials.inspect(ref.service, ref.account)).resolves.toMatchObject({ presence: 'PRESENT', accessPolicy: 'CURRENT' });
    }
    await expect(effect.query('/isolated/codex/plugin')).resolves.not.toBeNull();
  });

  it('reinstalls an exact service definition when registration vanished after bootstrap failed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-bootstrap-resume-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new DefinitionPresentWithoutRegistrationService(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });

    await expect(coordinator.install()).rejects.toThrow('simulated bootstrap failure after definition write');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('INSTALL');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'INSTALL') throw new Error('test install operation absent');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.phase).toBe('RESTART_VERIFYING');
    expect(service.readInstalledDefinition()).toBe(service.renderDefinition(stableCoreServiceDescriptor(layout)));
    await expect(service.isLoaded()).resolves.toBe(false);

    await coordinator.resumeInterruptedInstall();

    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(service.installCalls).toBe(2);
    expect(service.kickstartCalls).toBe(0);
  });

  it('resumes fresh materialization from the durable PREPARING identities after a process crash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-fresh-preparing-crash-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const delegate = materializer(layout);
    const crashing: InstallationArtifactMaterializer = {
      planStable: () => delegate.planStable(),
      prepare: (input) => {
        delegate.prepare(input);
        throw new Error('simulated crash after fresh materialization');
      },
      prepareRetained: (input) => delegate.prepareRetained(input),
    };
    const dependencies = {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    };
    await expect(new InstallationLifecycleCoordinator(layout, { ...dependencies, materializer: crashing }).install()).rejects.toThrow(
      'simulated crash after fresh materialization',
    );
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('INSTALL');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'INSTALL') throw new Error('test install operation absent');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.phase).toBe('PREPARING');

    await new InstallationLifecycleCoordinator(layout, {
      ...dependencies,
      materializer: delegate,
    }).resumeInterruptedInstall();
    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.installationState.mode).toBe('ACTIVE');
  });

  it('resumes retained materialization without replacing its data generation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-retained-preparing-crash-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const credentials = new InMemorySecureCredentialStore();
    const externalEffects = new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]);
    const delegate = materializer(layout);
    const dependencies = {
      launcher: service,
      credentials,
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    };
    const first = new InstallationLifecycleCoordinator(layout, { ...dependencies, materializer: delegate });
    await first.install();
    await first.uninstallRetainingData();
    const retained = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (retained.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_RETAINED') throw new Error('test retained state absent');
    const dataDir = retained.launcherControl.installationState.retainedDataGeneration.dataDir;
    const crashing: InstallationArtifactMaterializer = {
      planStable: () => delegate.planStable(),
      prepare: (input) => delegate.prepare(input),
      prepareRetained: (input) => {
        delegate.prepareRetained(input);
        throw new Error('simulated crash after retained materialization');
      },
    };
    await expect(new InstallationLifecycleCoordinator(layout, { ...dependencies, materializer: crashing }).reinstallRetained()).rejects.toThrow(
      'simulated crash after retained materialization',
    );
    await new InstallationLifecycleCoordinator(layout, {
      ...dependencies,
      materializer: delegate,
    }).resumeInterruptedInstall();
    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.installationState.mode).toBe('ACTIVE');
    if (recovered.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test active state absent');
    expect(recovered.launcherControl.installationState.activePair.dataDir).toBe(dataDir);
  });

  it('resumes retained uninstall after the DB revocation transaction commits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-uninstall-db-crash-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new FailOnceCredentialDeleteStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await expect(coordinator.uninstallRetainingData()).rejects.toThrow('simulated credential cleanup crash');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('UNINSTALL');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'UNINSTALL') throw new Error('test uninstall absent');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.phase).toBe('DB_REVOKED');

    await coordinator.uninstallRetainingData();
    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_RETAINED');
  });

  it('resumes retained uninstall when the service vanished before its phase CAS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-uninstall-service-crash-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CrashAfterServiceRemoval(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await expect(coordinator.uninstallRetainingData()).rejects.toThrow('simulated crash after service removal');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('UNINSTALL');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'UNINSTALL') throw new Error('test uninstall absent');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.phase).toBe('EFFECTS_CLEANED');
    expect(service.readInstalledDefinition()).toBeNull();

    await coordinator.uninstallRetainingData();
    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_RETAINED');
  });

  it('finalizes retained uninstall without rereading a partially cleaned operation artifact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-uninstall-finalizing-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CrashAfterServiceRemoval(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await expect(coordinator.uninstallRetainingData()).rejects.toThrow('simulated crash after service removal');
    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    const interrupted = store.read()!;
    if (interrupted.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test active pair absent');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'UNINSTALL') throw new Error('test uninstall operation absent');
    if (interrupted.coordinatorPayload.currentOperation.phasePayload.operationArtifact === null) throw new Error('test uninstall artifact absent');
    const pair = interrupted.launcherControl.installationState.activePair;
    const artifact = interrupted.coordinatorPayload.currentOperation.phasePayload.operationArtifact;
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      store.compareAndSwap(interrupted.launcherControl.storeRevision, baton, (value) => {
        const operation = value.coordinatorPayload.currentOperation;
        if (operation?.kind !== 'UNINSTALL') throw new Error('test uninstall operation changed');
        return {
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            activePairRevision: value.launcherControl.activePairRevision + 1,
            installationState: {
              mode: 'UNINSTALLED_DATA_RETAINED' as const,
              activePair: null,
              retainedDataGeneration: {
                dataGenerationId: pair.dataGenerationId,
                activePairBindingId: pair.activePairBindingId,
                dataDir: pair.dataDir,
                dataDirIdentity: pair.dataDirIdentity,
                lastBuildIdentity: pair.buildIdentity,
                provenance: pair.provenance,
                platform: pair.platform,
                arch: pair.arch,
                schemaFamily: pair.schemaFamily,
                schemaVersion: pair.schemaVersion,
                restoreEpoch: pair.restoreEpoch,
              },
            },
            launcherView: null,
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            serviceRef: null,
            currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, phase: 'FINALIZING' as const } },
          },
        };
      });
    } finally {
      baton.release();
    }
    rmSync(pair.executableRoot, { recursive: true });
    rmSync(join(artifact.root, 'deletion-plan.scj1'));

    await coordinator.uninstallRetainingData();
    const recovered = store.read()!;
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(recovered.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_RETAINED');
    expect(existsSync(artifact.root)).toBe(false);
  });

  it('runs fresh install through one artifact, target attestation and terminal CAS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-coordinator-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const credentials = new InMemorySecureCredentialStore();
    await new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    }).install();
    const stored = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(stored.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(stored.coordinatorPayload.currentOperation).toBeNull();
    expect(stored.coordinatorPayload.terminalReceipts).toHaveLength(1);
    expect(stored.coordinatorPayload.serviceRef?.definitionDigest).toBe(digest(service.renderDefinition(stableCoreServiceDescriptor(layout))));
    expect(stored.coordinatorPayload.credentialRefs).toHaveLength(2);
    expect(stored.coordinatorPayload.externalEffects.map(({ kind }) => kind)).toEqual(['codex-plugin']);
  });

  it('retains only the bound data generation after transactional revocation and exact cleanup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-retain-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const credentials = new InMemorySecureCredentialStore();
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    const active = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (active.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test active state missing');
    const { executableRoot, dataDir } = active.launcherControl.installationState.activePair;
    await coordinator.uninstallRetainingData();
    const retained = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(retained.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_RETAINED');
    expect(retained.launcherControl.applicationBarrier.mode).toBe('CLOSED');
    expect(retained.coordinatorPayload.serviceRef).toBeNull();
    expect(retained.coordinatorPayload.credentialRefs).toEqual([]);
    expect(retained.coordinatorPayload.externalEffects).toEqual([]);
    expect(retained.coordinatorPayload.terminalReceipts).toHaveLength(2);
    expect(() => rootIdentityV1(executableRoot, Error, HOST_PLATFORM)).toThrow();
    expect(rootIdentityV1(dataDir, Error, HOST_PLATFORM)).toBeDefined();

    await coordinator.reinstallRetained();
    const reinstalled = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(reinstalled.launcherControl.installationState.mode).toBe('ACTIVE');
    if (reinstalled.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test reinstall state missing');
    expect(reinstalled.launcherControl.installationState.activePair.dataDir).toBe(dataDir);
    expect(reinstalled.launcherControl.installationState.activePair.executableRoot).not.toBe(executableRoot);
    expect(reinstalled.coordinatorPayload.credentialRefs).toHaveLength(2);
    expect(reinstalled.coordinatorPayload.externalEffects.map(({ kind }) => kind)).toEqual(['codex-plugin']);
    expect(reinstalled.coordinatorPayload.terminalReceipts).toHaveLength(3);
  });

  it('deletes only the digest-authorized retained data generation and can reinstall fresh', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-delete-data-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await coordinator.uninstallRetainingData();
    const plan = coordinator.planDeleteData();
    expect(plan.files.some(({ path }) => path === 'sapilume.db')).toBe(true);
    expect(plan.totalBytes).toBeGreaterThan(0);
    expect(() => coordinator.deleteData('0'.repeat(64))).toThrow('authorization digest is stale');
    coordinator.deleteData(plan.authorizationDigest);

    const deleted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(deleted.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_DELETED');
    expect(deleted.coordinatorPayload.currentOperation).toBeNull();
    expect(deleted.coordinatorPayload.terminalReceipts.at(-1)?.summaryCode).toBe('UNINSTALL_DATA_DELETED');
    expect(existsSync(plan.dataDir)).toBe(false);
    expect(existsSync(layout.stableRuntimeRoot)).toBe(true);
    expect(existsSync(layout.stableLauncherPath)).toBe(true);

    await coordinator.reinstallFresh();
    const reinstalled = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(reinstalled.launcherControl.installationState.mode).toBe('ACTIVE');
    if (reinstalled.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fresh reinstall state absent');
    expect(reinstalled.launcherControl.installationState.activePair.dataDir).not.toBe(plan.dataDir);
    expect(reinstalled.coordinatorPayload.terminalReceipts).toHaveLength(4);
  });

  it('rejects delete-data authorization when retained bytes change after planning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-delete-data-stale-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: new CompletingLifecycleService(root, layout.lifecycleStorePath),
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await coordinator.uninstallRetainingData();
    const plan = coordinator.planDeleteData();
    writeFileSync(join(plan.dataDir, 'changed-after-plan.scj1'), '{}', { mode: 0o600 });
    expect(() => coordinator.deleteData(plan.authorizationDigest)).toThrow('authorization digest is stale');
    expect(existsSync(plan.dataDir)).toBe(true);
    expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()!.coordinatorPayload.currentOperation).toBeNull();
  });

  it('resumes an authorized deletion when the data root vanished before its phase CAS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-delete-data-crash-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await coordinator.uninstallRetainingData();
    const engine = new InstallationLifecycleDeleteData(layout, service);
    const plan = engine.plan();
    engine.prepareAuthorization(plan.authorizationDigest);
    const preparing = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(preparing.coordinatorPayload.currentOperation?.kind).toBe('UNINSTALL');
    if (preparing.coordinatorPayload.currentOperation?.kind !== 'UNINSTALL') throw new Error('delete preparation absent');
    expect(preparing.coordinatorPayload.currentOperation.phasePayload.phase).toBe('PREPARING');
    expect(preparing.coordinatorPayload.currentOperation.phasePayload.operationArtifact).toBeNull();
    engine.authorize(plan.authorizationDigest);
    const authorized = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(authorized.coordinatorPayload.currentOperation?.kind).toBe('UNINSTALL');
    if (authorized.coordinatorPayload.currentOperation?.kind !== 'UNINSTALL') throw new Error('delete operation absent');
    expect(authorized.coordinatorPayload.currentOperation.phasePayload.phase).toBe('DELETE_AUTHORIZED');

    rmSync(plan.dataDir, { recursive: true });
    engine.resumeAuthorized(plan.authorizationDigest);
    const recovered = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(recovered.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_DELETED');
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
  });

  it('persists the authorized remaining suffix and resumes delete-data after one unlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-delete-progress-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials: new InMemorySecureCredentialStore(),
      materializer: materializer(layout),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await coordinator.install();
    await coordinator.uninstallRetainingData();
    const engine = new InstallationLifecycleDeleteData(layout, service);
    const plan = engine.plan();
    engine.authorize(plan.authorizationDigest);

    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    const authorized = store.read()!;
    const inventory = Buffer.from(
      canonicalJsonScj1({ schema: 'DATA_GENERATION_DELETE_INVENTORY_V1', files: plan.files }, (detail) => new Error(detail)),
      'utf8',
    );
    const first = plan.files[0]!;
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      expect(() =>
        runArtifactDeletionWithProgress({
          store,
          current: authorized,
          baton,
          kind: 'UNINSTALL',
          objectRef: plan.dataDir,
          inventoryBytes: inventory,
          remove: (progress) => {
            rmSync(join(plan.dataDir, ...first.path.split('/')));
            progress.checkpoint(1);
            throw new Error('simulated process exit after checkpoint');
          },
        }),
      ).toThrow('simulated process exit after checkpoint');
    } finally {
      baton.release();
    }
    const interrupted = store.read()!;
    expect(interrupted.coordinatorPayload.currentOperation?.kind).toBe('UNINSTALL');
    if (interrupted.coordinatorPayload.currentOperation?.kind !== 'UNINSTALL') throw new Error('delete operation disappeared');
    expect(interrupted.coordinatorPayload.currentOperation.phasePayload.artifactDeletionProgress?.items).toEqual([
      {
        objectRef: plan.dataDir,
        inventorySha256: createHash('sha256').update(inventory).digest('hex'),
        nextOrdinal: 1,
      },
    ]);

    engine.resumeAuthorized(plan.authorizationDigest);
    const recovered = store.read()!;
    expect(recovered.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_DELETED');
    expect(recovered.coordinatorPayload.currentOperation).toBeNull();
    expect(existsSync(plan.dataDir)).toBe(false);
  });

  it('rolls a fresh reinstall hard crash back to the exact deleted-data state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-fresh-reinstall-rollback-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const credentials = new InMemorySecureCredentialStore();
    const externalEffects = new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]);
    const firstService = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const first = new InstallationLifecycleCoordinator(layout, {
      launcher: firstService,
      credentials,
      materializer: materializer(layout),
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await first.install();
    await first.uninstallRetainingData();
    const plan = first.planDeleteData();
    first.deleteData(plan.authorizationDigest);
    const deleted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!.launcherControl.installationState;

    const crashingService = new HardCrashLifecycleService(root, layout.lifecycleStorePath);
    const second = new InstallationLifecycleCoordinator(layout, {
      launcher: crashingService,
      credentials,
      materializer: materializer(layout),
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await expect(second.reinstallFresh()).rejects.toThrow('INSTALLATION_LIFECYCLE_ACTIVATION_DID_NOT_COMPLETE');
    const interrupted = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (interrupted.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fresh reinstall pair absent');
    const failedPair = interrupted.launcherControl.installationState.activePair;
    await new InstallationLifecycleInstallRollback(layout, {
      launcher: crashingService,
      credentials,
      externalEffects,
    }).execute();

    const rolledBack = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(rolledBack.launcherControl.installationState).toEqual(deleted);
    expect(rolledBack.coordinatorPayload.terminalReceipts.at(-1)?.summaryCode).toBe('FRESH_REINSTALL_ROLLED_BACK');
    expect(existsSync(failedPair.executableRoot)).toBe(false);
    expect(existsSync(failedPair.dataDir)).toBe(false);
    expect(existsSync(layout.stableRuntimeRoot)).toBe(true);
    expect(existsSync(layout.stableLauncherPath)).toBe(true);
  });
});
