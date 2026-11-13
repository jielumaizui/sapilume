import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { acknowledgeStableRollbackBootstrap, attestStableCoreService } from './stable-core-bootstrap.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';

const roots: string[] = [];
const pendingCleanup = new Set<() => void>();
afterEach(() => {
  if (process.platform === 'win32') {
    const cleanups = [...pendingCleanup].reverse();
    pendingCleanup.clear();
    runAllCleanups('rollback bootstrap fixture cleanup failed', [
      ...cleanups,
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  pendingCleanup.clear();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

class Service implements CoreServiceController {
  readonly serviceKind = process.platform === 'win32' ? ('windows-task' as const) : ('macos-launch-agent' as const);
  readonly serviceId = 'com.sapilume.package-upgrade-test';
  readonly definitionPath: string;
  constructor(
    root: string,
    private readonly installed = 'stable-package-service',
  ) {
    this.definitionPath = join(root, 'control', 'package-service');
  }
  renderDefinition(): string {
    return 'stable-package-service';
  }
  readInstalledDefinition(): string {
    return this.installed;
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

const descriptor: CoreServiceDescriptor = { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' };

describe('stable cross-version Core bootstrap', () => {
  it('rejects native service definition drift before acknowledging a rollback', async () => {
    await expect(attestStableCoreService(new Service('/tmp', 'drifted-service'), descriptor)).rejects.toThrow('native service binding is not exact');
  });

  it('acknowledges an E previous pair against a v3 package operation without parsing or rewriting coordinator facts', async () => {
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-e-v3-bootstrap-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    const closeDatabase = () => scenario.liveDatabase.close();
    pendingCleanup.add(() => scenario.baton.release());
    pendingCleanup.add(closeDatabase);
    await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    closeDatabase();
    pendingCleanup.delete(closeDatabase);
    let stable = readStableLauncherStoreFile(scenario.store.path);
    for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET', 'WRITE_TARGET_INTENT', 'HANDLE_TARGET_HARD_CRASH', 'SWITCH_TO_PREVIOUS'] as const) {
      stable = writeStableLauncherStoreFile(
        scenario.store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: stable.launcherControl,
          transition,
          nowMs: 10,
          ...(transition === 'WRITE_TARGET_INTENT' ? { attemptId: '00000000-0000-4000-8000-000000000001' } : {}),
        }),
        scenario.baton,
      );
    }
    const rollbackAttempt = '00000000-0000-4000-8000-000000000002';
    stable = writeStableLauncherStoreFile(
      scenario.store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition: 'WRITE_PREVIOUS_INTENT',
        nowMs: 11,
        attemptId: rollbackAttempt,
      }),
      scenario.baton,
    );
    const opaqueBefore = stable.coordinatorPayloadScj1;
    await acknowledgeStableRollbackBootstrap({
      storePath: scenario.store.path,
      baton: scenario.baton,
      pair: scenario.previousPair,
      launchAttemptToken: rollbackAttempt,
      uiRoot: join(scenario.previousPair.executableRoot, scenario.previousPair.uiRootRelative),
      nowMs: 12,
      service: new Service(scenario.installationRoot),
      serviceDescriptor: descriptor,
    });
    const after = readStableLauncherStoreFile(scenario.store.path);
    expect(after.storeVersion).toBe(3);
    expect(after.coordinatorPayloadScj1).toBe(opaqueBefore);
    expect(after.launcherControl).toMatchObject({
      applicationBarrier: { mode: 'CLOSED' },
      installationState: { mode: 'ACTIVE', activePair: { pairId: scenario.previousPair.pairId } },
      launcherView: null,
      operationControl: { status: 'ROLLED_BACK' },
    });
    scenario.baton.release();
  }, 30_000);
});
