import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import type { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { attestStableCoreActivation } from './lifecycle-activation.js';
import { replaceOwnedStableLauncherBytes } from './package-upgrade-activation.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';

const roots: string[] = [];
const scenarios: Array<ReturnType<typeof createPackageUpgradeScenario>> = [];
afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('package upgrade fixture cleanup failed', [
      ...scenarios
        .splice(0)
        .reverse()
        .flatMap((scenario) => [
          () => {
            if (scenario.liveDatabase.isOpen) scenario.liveDatabase.close();
          },
          () => scenario.baton.release(),
        ]),
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const utf8Digest = (content: string): string => createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

class OwnedService implements CoreServiceController {
  readonly serviceKind = process.platform === 'win32' ? ('windows-task' as const) : ('macos-launch-agent' as const);
  readonly serviceId = 'com.sapilume.package-upgrade-test';
  readonly definitionPath: string;
  constructor(
    private readonly definition: string,
    root: string,
  ) {
    this.definitionPath = join(root, 'control', 'package-service');
  }
  renderDefinition(): string {
    return this.definition;
  }
  readInstalledDefinition(): string {
    return this.definition;
  }
  install(): Promise<void> {
    return Promise.resolve();
  }
  kickstart(): Promise<void> {
    return Promise.resolve();
  }
  unload(): Promise<void> {
    return Promise.resolve();
  }
  removeDefinition(): void {}
  uninstall(): Promise<void> {
    return Promise.resolve();
  }
  isLoaded(): Promise<boolean> {
    return Promise.resolve(true);
  }
  loadedPid(): Promise<number> {
    return Promise.resolve(process.pid);
  }
  ownsRuntime(): Promise<boolean> {
    return Promise.resolve(true);
  }
  uninstallRecoveryAction(): string {
    return 'test';
  }
}

function launchTransition(
  store: InstallationLifecycleStore,
  baton: InstallationLifecycleLockBaton,
  transitions: readonly Parameters<typeof applyStableLauncherTransition>[0]['transition'][],
  attemptId?: string,
): void {
  let stable = readStableLauncherStoreFile(store.path);
  for (const transition of transitions) {
    stable = writeStableLauncherStoreFile(
      store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition: transition as never,
        nowMs: Date.now(),
        attemptId,
      }),
      baton,
    );
  }
}

describe('package upgrade stable launcher replacement crash recovery', () => {
  it('atomically replaces the exact lifecycle-owned launcher with pinned target bytes', () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-launcher-swap-atomic-'));
    roots.push(created);
    const launcherPath = join(created, 'sapilume-stable-launcher.cjs');
    const targetPath = join(created, 'candidate-stable-launcher.cjs');
    const previous = '// previous stable launcher\n';
    const target = '// candidate stable launcher\n';
    writeFileSync(launcherPath, previous, { mode: 0o600 });
    writeFileSync(targetPath, target, { mode: 0o600 });

    expect(
      replaceOwnedStableLauncherBytes(
        { path: launcherPath, digest: utf8Digest(previous), contractVersion: 1 },
        { path: targetPath, digest: utf8Digest(target) },
      ),
    ).toEqual({ path: launcherPath, digest: utf8Digest(target), contractVersion: 1 });
    expect(readFileSync(launcherPath, 'utf8')).toBe(target);
  });

  it('resumes when the old exact launcher was removed before the target was published', () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-launcher-swap-missing-'));
    roots.push(created);
    const launcherPath = join(created, 'sapilume-stable-launcher.cjs');
    const targetPath = join(created, 'candidate-stable-launcher.cjs');
    const previous = '// previous stable launcher\n';
    const target = '// candidate stable launcher\n';
    writeFileSync(launcherPath, previous, { mode: 0o600 });
    writeFileSync(targetPath, target, { mode: 0o600 });

    // Persisted crash state from the old remove -> create implementation.
    rmSync(launcherPath);

    expect(
      replaceOwnedStableLauncherBytes(
        { path: launcherPath, digest: utf8Digest(previous), contractVersion: 1 },
        { path: targetPath, digest: utf8Digest(target) },
      ),
    ).toEqual({ path: launcherPath, digest: utf8Digest(target), contractVersion: 1 });
    expect(existsSync(launcherPath)).toBe(true);
    expect(readFileSync(launcherPath, 'utf8')).toBe(target);
  });
});

describe.skipIf(process.platform !== 'win32')('package upgrade stable launcher replacement (Windows)', () => {
  it('replaces the installation stable launcher with the activated generation artifact on success', { timeout: 30_000 }, async () => {
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-launcher-swap-success-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    if (process.platform === 'win32') scenarios.push(scenario);
    const { installationRoot, store, baton, liveDatabase: database } = scenario;
    const launcherPath = join(installationRoot, 'control', 'launcher', 'sapilume-stable-launcher.cjs');
    const previousLauncher = readFileSync(launcherPath, 'utf8');
    const prepared = await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: installationRoot,
      isolationToken: isolatedPackageUpgradeToken(installationRoot),
    });
    database.close();

    const attemptId = randomUUID();
    launchTransition(store, baton, ['ADVANCE_PREPARED', 'ACTIVATE_TARGET', 'WRITE_TARGET_INTENT'], attemptId);
    await attestStableCoreActivation({
      storePath: store.path,
      generationsRoot: join(installationRoot, 'generations'),
      backupRoot: scenario.input.backupRoot,
      baton,
      pair: prepared.targetPair,
      launchAttemptToken: attemptId,
      uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
      nowMs: Date.now(),
      service: new OwnedService('stable-package-service', installationRoot),
      serviceDescriptor: { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' } as CoreServiceDescriptor,
    });

    const activatedLauncher = readFileSync(join(prepared.targetPair.executableRoot, 'core', 'stable-launcher.cjs'), 'utf8');
    expect(readFileSync(launcherPath, 'utf8')).toBe(activatedLauncher);
    expect(activatedLauncher).not.toBe(previousLauncher);
    const terminal = store.readV3()!;
    expect(terminal.launcherControl.stableLauncher).toEqual({
      path: launcherPath,
      digest: utf8Digest(activatedLauncher),
      contractVersion: 1,
    });
    expect(terminal.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({ kind: 'PACKAGE_UPGRADE', outcome: 'COMPLETED' });
    // Exactly one launcher, no second launcher, wrapper or operation residue.
    expect(readdirSync(dirname(launcherPath))).toEqual(['sapilume-stable-launcher.cjs']);
  });

  it('keeps the previous stable launcher byte-exact when the target rolls back', { timeout: 30_000 }, async () => {
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-launcher-swap-rollback-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    if (process.platform === 'win32') scenarios.push(scenario);
    const { installationRoot, store, baton, liveDatabase: database, previousPair } = scenario;
    const launcherPath = join(installationRoot, 'control', 'launcher', 'sapilume-stable-launcher.cjs');
    const previousLauncher = readFileSync(launcherPath, 'utf8');
    await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: installationRoot,
      isolationToken: isolatedPackageUpgradeToken(installationRoot),
    });
    database.close();

    launchTransition(store, baton, ['ADVANCE_PREPARED', 'ACTIVATE_TARGET', 'WRITE_TARGET_INTENT'], randomUUID());
    launchTransition(store, baton, ['HANDLE_TARGET_HARD_CRASH', 'SWITCH_TO_PREVIOUS']);
    const previousAttemptId = randomUUID();
    launchTransition(store, baton, ['WRITE_PREVIOUS_INTENT'], previousAttemptId);
    await attestStableCoreActivation({
      storePath: store.path,
      generationsRoot: join(installationRoot, 'generations'),
      backupRoot: scenario.input.backupRoot,
      baton,
      pair: previousPair,
      launchAttemptToken: previousAttemptId,
      uiRoot: join(previousPair.executableRoot, previousPair.uiRootRelative),
      nowMs: Date.now(),
      service: new OwnedService('stable-package-service', installationRoot),
      serviceDescriptor: { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' } as CoreServiceDescriptor,
    });

    expect(readFileSync(launcherPath, 'utf8')).toBe(previousLauncher);
    const terminal = store.readV3()!;
    expect(terminal.launcherControl.stableLauncher.digest).toBe(utf8Digest(previousLauncher));
    expect(terminal.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({ kind: 'PACKAGE_UPGRADE', outcome: 'ROLLED_BACK' });
    expect(readdirSync(dirname(launcherPath))).toEqual(['sapilume-stable-launcher.cjs']);
  });

  it('fails closed on a drifted stable launcher instead of overwriting it', { timeout: 30_000 }, async () => {
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-launcher-swap-foreign-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    if (process.platform === 'win32') scenarios.push(scenario);
    const { installationRoot, store, baton, liveDatabase: database } = scenario;
    const launcherPath = join(installationRoot, 'control', 'launcher', 'sapilume-stable-launcher.cjs');
    const previousLauncher = readFileSync(launcherPath, 'utf8');
    const prepared = await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: installationRoot,
      isolationToken: isolatedPackageUpgradeToken(installationRoot),
    });
    database.close();

    const foreign = '// foreign stable launcher drift\n';
    writeFileSync(launcherPath, foreign, { mode: 0o600 });
    const attemptId = randomUUID();
    launchTransition(store, baton, ['ADVANCE_PREPARED', 'ACTIVATE_TARGET', 'WRITE_TARGET_INTENT'], attemptId);
    await expect(
      attestStableCoreActivation({
        storePath: store.path,
        generationsRoot: join(installationRoot, 'generations'),
        backupRoot: scenario.input.backupRoot,
        baton,
        pair: prepared.targetPair,
        launchAttemptToken: attemptId,
        uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
        nowMs: Date.now(),
        service: new OwnedService('stable-package-service', installationRoot),
        serviceDescriptor: { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' } as CoreServiceDescriptor,
      }),
    ).rejects.toThrow(/stable launcher drifted from the lifecycle owner/u);

    expect(readFileSync(launcherPath, 'utf8')).toBe(foreign);
    expect(store.readV3()!.launcherControl.stableLauncher.digest).toBe(utf8Digest(previousLauncher));
  });
});
