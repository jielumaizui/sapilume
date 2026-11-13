import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireInstallationLifecycleLock } from '../src/composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from '../src/composition/installation-lifecycle-store.js';
import { nativeLockDurability } from '../src/composition/native-lock-durability.js';
import { inspectStableLaunch } from '../src/composition/stable-launcher-main.js';
import { runAllCleanups } from '../src/support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../src/test-support/installation-lifecycle-fixture.js';
import { removeInstallationFixtureRootGate } from '../src/test-support/temporary-installation-root.js';

const roots: string[] = [];
const batons: Array<ReturnType<typeof acquireInstallationLifecycleLock>> = [];
afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('lifecycle performance fixture cleanup failed', [
      ...batons
        .splice(0)
        .reverse()
        .map((baton) => () => baton.release()),
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => {
          removeInstallationFixtureRootGate(root);
          rmSync(root, { recursive: true, force: true });
        }),
    ]);
    return;
  }
  while (roots.length > 0) {
    const root = roots.pop()!;
    removeInstallationFixtureRootGate(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function percentile(values: readonly number[], fraction: number): number {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * fraction) - 1)]!;
}

describe('P2-06E lifecycle performance', () => {
  it('keeps 1000 durable store CAS operations and stable-launch reads bounded', () => {
    const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-performance-'));
    roots.push(installationRoot);
    const controlRoot = join(installationRoot, 'control');
    mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
    const store = new InstallationLifecycleStore(join(controlRoot, 'installation-lifecycle.json'));
    const baton = acquireInstallationLifecycleLock(controlRoot, 'INSTALLER', nativeLockDurability);
    if (process.platform === 'win32') batons.push(baton);
    store.create(lifecyclePayloadFixture(installationRoot, 'ACTIVE'), baton);

    const casMs: number[] = [];
    for (let revision = 0; revision < 1_000; revision += 1) {
      const started = performance.now();
      store.compareAndSwap(revision, baton, (current) => ({
        ...current,
        launcherControl: { ...current.launcherControl, storeRevision: revision + 1 },
      }));
      casMs.push(performance.now() - started);
    }
    baton.release();

    const launchReadMs: number[] = [];
    for (let index = 0; index < 1_000; index += 1) {
      const started = performance.now();
      expect(inspectStableLaunch(['--installation-root', installationRoot]).action).toBe('START_ACTIVE');
      launchReadMs.push(performance.now() - started);
    }
    const receipt = {
      schema: 'P2_06E_LIFECYCLE_PERFORMANCE_V1',
      corpus: 1_000,
      storeCasP95Ms: percentile(casMs, 0.95),
      storeCasMaxMs: Math.max(...casMs),
      stableLaunchReadP95Ms: percentile(launchReadMs, 0.95),
      stableLaunchReadMaxMs: Math.max(...launchReadMs),
    };
    console.log(JSON.stringify(receipt));
    expect(receipt.storeCasP95Ms).toBeLessThanOrEqual(25);
    expect(receipt.stableLaunchReadP95Ms).toBeLessThanOrEqual(5);
  }, 30_000);
});
