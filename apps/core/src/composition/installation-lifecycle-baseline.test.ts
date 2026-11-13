import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capabilityRuntimeFencePath } from '../adapters/capability-runtime/quickjs-fence.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';

import { runAllCleanups } from '../support/resource-cleanup.js';
import {
  BaselineHardCrashLifecycleService,
  BootstrapRequiredLifecycleService,
  FailingStableUnloadService,
  RetirementDriftLifecycleEffectOwner,
} from '../test-support/installation-lifecycle-coordinator-fixtures.js';
import { lifecycleTestMaterializer as materializer } from '../test-support/lifecycle-install-materializer-fixture.js';
import {
  CompletingLifecycleService,
  drainLifecycleServiceAttestations,
  SecondaryLifecycleEffectOwner,
  TestLifecycleEffectOwner,
} from '../test-support/lifecycle-native-fixtures.js';

import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';

import { resolveInstallLayout } from './install-layout.js';

import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';

import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import * as legacyData from './legacy-data-generation-materializer.js';

import { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';

import { defaultMigrationsDir } from './paths.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  const failures: unknown[] = [];
  try {
    await drainLifecycleServiceAttestations();
  } catch (error) {
    failures.push(error);
  }
  try {
    runAllCleanups(
      'installation lifecycle coordinator fixture cleanup failed',
      roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    );
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'lifecycle attestation and directory cleanup failed');
});

/**
 * POSIX assertions keep their exact mode values. Windows represents only the
 * owner-write bit in stat mode, so every writable chmod profile collapses to
 * the exact host value 0o666 there.
 */
const expectedMode = (posix: number): number => (process.platform === 'win32' ? 0o666 : posix);

describe('installation lifecycle baseline adoption', () => {
  it.each([false, true])('adopts a service-only legacy installation without external Agent effects (resume=%s)', async (resume) => {
    const container = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-baseline-service-only-'));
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
    const refs = [CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE]
      .map((service) => ({ service, account }))
      .sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
    writeFileSync(join(root, 'installation.identity.json'), JSON.stringify({ schemaVersion: 1, installationId, credentialAccounts: refs }), { mode: 0o600 });
    const service = resume ? new FailingStableUnloadService(root, layout.lifecycleStorePath) : new CompletingLifecycleService(root, layout.lifecycleStorePath);
    service.seedInstalled({
      programArguments: [layout.nodePath, layout.coreMainPath, 'serve', '--data-dir', layout.dataDir],
      environment: {},
      stdoutPath: join(root, 'logs', 'core.stdout.log'),
      stderrPath: join(root, 'logs', 'core.stderr.log'),
    });
    writeFileSync(
      join(root, 'external-change-inventory.json'),
      JSON.stringify({
        version: 1,
        updatedAtMs: 1,
        entries: [{ kind: 'core-launch-agent', objectRef: service.definitionPath, action: 'installed', revertAction: 'remove' }],
      }),
      { mode: 0o600 },
    );
    const credentials = new InMemorySecureCredentialStore();
    for (const ref of refs) await credentials.create(ref.service, ref.account, 'b'.repeat(32));
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer: materializer(layout),
      legacyExternalEffects: new LifecycleExternalEffectRegistry([]),
      externalEffects: new LifecycleExternalEffectRegistry([]),
      migrationsDir: defaultMigrationsDir,
      controlCenterPort: 43119,
      terminalTimeoutMs: 2_000,
      terminalPollIntervalMs: 1,
    });

    if (resume) {
      await expect(coordinator.adoptLegacy()).rejects.toThrow('simulated supervisor crash after target attestation');
      expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()?.coordinatorPayload.currentOperation).toMatchObject({
        kind: 'BASELINE_ADOPT',
        phasePayload: { phase: 'TARGET_ATTESTED' },
      });
    }
    await coordinator.adoptLegacy();

    const stored = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(stored.launcherControl.installationId).toBe(installationId);
    expect(stored.launcherControl.installationState.mode).toBe('ACTIVE');
    expect(stored.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(stored.coordinatorPayload.currentOperation).toBeNull();
    expect(stored.coordinatorPayload.terminalReceipts.at(-1)?.summaryCode).toBe('BASELINE_ADOPTED');
    expect(await service.isLoaded()).toBe(true);
    expect(existsSync(join(root, 'installation.identity.json'))).toBe(false);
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

    const targets: Array<{ dataGenerationId: string; activePairBindingId: string }> = [];
    const delegate = legacyData.materializeLegacyDataGeneration;
    const observe = vi.spyOn(legacyData, 'materializeLegacyDataGeneration').mockImplementation((input) => {
      targets.push({ dataGenerationId: input.dataGenerationId, activePairBindingId: input.activePairBindingId });
      return delegate(input);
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
    const afterFailure = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    const operation = afterFailure.coordinatorPayload.currentOperation;
    expect(operation?.kind).toBe('BASELINE_ADOPT');
    expect(operation?.phasePayload).toMatchObject({ phase: 'PREPARING', dataStaging: null });
    expect(targets).toHaveLength(1);
    expect(existsSync(join(layout.generationsRoot, 'data', targets[0]!.dataGenerationId))).toBe(false);
    const writer = openDatabase(databasePath, 5_000);
    try {
      writer.run('INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)', 'after-compensation', 'new logical write', 2);
    } finally {
      writer.close();
    }
    const inventoryPath = join(root, 'external-change-inventory.json');
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
    inventory.entries[0].objectRef = '/legacy/codex/plugin';
    writeFileSync(inventoryPath, JSON.stringify(inventory), { mode: 0o600 });
    const retryService = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    retryService.seedInstalled(legacyDescriptor);
    const retry = new InstallationLifecycleCoordinator(layout, {
      launcher: retryService,
      credentials,
      materializer: materializer(layout),
      legacyExternalEffects: new LifecycleExternalEffectRegistry([legacyEffect]),
      externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner('/managed/codex/plugin')]),
      migrationsDir: defaultMigrationsDir,
      controlCenterPort: 43119,
      terminalTimeoutMs: 1_000,
      terminalPollIntervalMs: 1,
    });
    await retry.adoptLegacy();
    observe.mockRestore();
    expect(targets).toHaveLength(2);
    expect(targets[1]).toEqual(targets[0]);
    const final = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(final.coordinatorPayload.currentOperation).toBeNull();
    expect(final.launcherControl.installationState.mode).toBe('ACTIVE');
    const copied = openDatabase(join(layout.generationsRoot, 'data', targets[0]!.dataGenerationId, 'sapilume.db'), 5_000);
    try {
      expect(copied.get('SELECT value FROM app_settings WHERE key = ?', 'after-compensation')).toEqual({ value: 'new logical write' });
    } finally {
      copied.close();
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

    const fencePath = capabilityRuntimeFencePath(realpathSync.native(root));
    const inheritedFence = secureNativeFiles.acquireProcessFence(fencePath);
    expect(inheritedFence).not.toBeNull();
    try {
      await expect(coordinator.adoptLegacy()).rejects.toThrow('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
      expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()).toBeNull();
      expect(service.readInstalledDefinition()).toBe(service.renderDefinition(legacyDescriptor));
      expect(statSync(root).mode & 0o7777).toBe(expectedMode(0o755));
      expect(statSync(join(root, 'sapilume.db')).mode & 0o7777).toBe(expectedMode(0o644));
      expect(await managedEffect.query('/managed/codex/plugin')).toBeNull();
    } finally {
      closeSync(inheritedFence!);
    }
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
    expect(statSync(fencePath).size).toBe(0);
  });
});
