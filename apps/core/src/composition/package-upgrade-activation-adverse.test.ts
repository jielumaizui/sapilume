import { createHash, randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { InstallationLifecyclePayloadV3Schema } from './installation-lifecycle-contract.js';
import { finalizePackageUpgradeActivation, finalizePackageUpgradeRollback } from './package-upgrade-activation.js';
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
const digest = (value: unknown): string =>
  createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value), 'utf8'))
    .digest('hex');

async function preparedScenario(prefix: string) {
  const created = createInstallationFixtureRoot(join(tmpdir(), prefix), roots);
  const scenario = createPackageUpgradeScenario(created);
  if (process.platform === 'win32') scenarios.push(scenario);
  const prepared = await runIsolatedPackageUpgrade({
    ...scenario.input,
    isolationRoot: scenario.installationRoot,
    isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
  });
  scenario.liveDatabase.close();
  return { scenario, prepared };
}

describe('package upgrade activation adverse paths', () => {
  it('rejects a forged activation receipt before package state or artifacts change', async () => {
    const { scenario, prepared } = await preparedScenario('sapilume-package-forged-activation-');
    let stable = readStableLauncherStoreFile(scenario.store.path);
    for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET'] as const) {
      stable = writeStableLauncherStoreFile(
        scenario.store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: stable.launcherControl,
          transition,
          nowMs: 10,
        }),
        scenario.baton,
      );
    }
    const attemptId = randomUUID();
    stable = writeStableLauncherStoreFile(
      scenario.store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition: 'WRITE_TARGET_INTENT',
        nowMs: 10,
        attemptId,
      }),
      scenario.baton,
    );
    const beforeRestart = scenario.store.readV3()!;
    scenario.store.compareAndSwapV3(beforeRestart.launcherControl.storeRevision, scenario.baton, (current) => {
      const operation = current.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'PACKAGE_UPGRADE') throw new Error('package operation is absent');
      return InstallationLifecyclePayloadV3Schema.parse({
        ...current,
        launcherControl: { ...current.launcherControl, storeRevision: current.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...current.coordinatorPayload,
          currentOperation: {
            ...operation,
            phasePayload: { ...operation.phasePayload, phase: 'RESTART_VERIFYING' },
          },
        },
      });
    });
    const frozen = scenario.store.readV3()!;
    await expect(
      finalizePackageUpgradeActivation({
        storePath: scenario.store.path,
        generationsRoot: join(scenario.installationRoot, 'generations'),
        backupRoot: scenario.input.backupRoot,
        baton: scenario.baton,
        operationId: prepared.operationId,
        launchAttemptToken: attemptId,
        nowMs: 11,
        activationReceipt: {
          schema: 'LIFECYCLE_ACTIVATION_RECEIPT_V1',
          operationId: prepared.operationId,
          pairRef: { pairId: prepared.targetPair.pairId, pairSha256: digest(prepared.targetPair) },
          activePairBindingId: prepared.targetPair.activePairBindingId,
          serviceDefinitionDigest: '0'.repeat(64),
          buildIdentity: prepared.targetPair.buildIdentity,
          schemaFamily: prepared.targetPair.schemaFamily,
          schemaVersion: prepared.targetPair.schemaVersion,
          restoreEpoch: prepared.targetPair.restoreEpoch,
          health: 'PASSED',
          ui: 'PASSED',
          observedAtMs: 11,
        },
      }),
    ).rejects.toThrow('target activation receipt is invalid');
    expect(scenario.store.readV3()).toEqual(frozen);
    expect(existsSync(prepared.targetPair.executableRoot)).toBe(true);
    scenario.baton.release();
  }, 15_000);

  it('rejects rollback unless the active pair is the exact previous pair', async () => {
    const { scenario, prepared } = await preparedScenario('sapilume-package-foreign-rollback-');
    const current = scenario.store.readV3()!;
    scenario.store.compareAndSwapV3(current.launcherControl.storeRevision, scenario.baton, (live) => ({
      ...live,
      launcherControl: {
        ...live.launcherControl,
        storeRevision: live.launcherControl.storeRevision + 1,
        activePairRevision: live.launcherControl.activePairRevision + 1,
        installationState: { mode: 'ACTIVE', activePair: prepared.targetPair, retainedDataGeneration: null },
        launcherView: null,
        operationControl: {
          operationId: prepared.operationId,
          kindToken: 'PACKAGE_UPGRADE',
          status: 'ROLLED_BACK',
          updatedAtMs: 12,
        },
      },
    }));
    const frozen = scenario.store.readV3()!;
    await expect(
      finalizePackageUpgradeRollback({
        storePath: scenario.store.path,
        generationsRoot: join(scenario.installationRoot, 'generations'),
        backupRoot: scenario.input.backupRoot,
        baton: scenario.baton,
        operationId: prepared.operationId,
        nowMs: 13,
      }),
    ).rejects.toThrow('rollback context is invalid');
    expect(scenario.store.readV3()).toEqual(frozen);
    expect(existsSync(prepared.targetPair.executableRoot)).toBe(true);
    expect(existsSync(prepared.targetPair.dataDir)).toBe(true);
    scenario.baton.release();
  }, 15_000);
});
