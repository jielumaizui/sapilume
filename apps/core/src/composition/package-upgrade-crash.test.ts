import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { InstallationLifecyclePayloadV3 } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { attestStableCoreActivation } from './lifecycle-activation.js';
import { lifecycleOperationArtifactState } from './lifecycle-operation-artifact.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

type ReceiptBoundary = 'migrate' | 'attest';
type CrashTiming = 'BEFORE_CAS' | 'AFTER_CAS';
type PackagePhase = Extract<
  NonNullable<InstallationLifecyclePayloadV3['coordinatorPayload']['currentOperation']>,
  { kind: 'PACKAGE_UPGRADE' }
>['phasePayload']['phase'];

class ReceiptCrashStore extends InstallationLifecycleStore {
  private crashed = false;

  constructor(
    path: string,
    private readonly boundary: ReceiptBoundary,
    private readonly timing: CrashTiming,
  ) {
    super(path);
  }

  private matches(value: InstallationLifecyclePayloadV3): boolean {
    const operation = value.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'PACKAGE_UPGRADE') return false;
    return (
      operation.phasePayload.candidateReceipts[this.boundary] !== null &&
      operation.phasePayload.phase === (this.boundary === 'migrate' ? 'CANDIDATE_MIGRATING' : 'CANDIDATE_ATTESTING')
    );
  }

  override compareAndSwapV3(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3,
  ): InstallationLifecyclePayloadV3 {
    if (this.timing === 'BEFORE_CAS') {
      return super.compareAndSwapV3(expectedRevision, baton, (current) => {
        const next = update(current);
        if (!this.crashed && this.matches(next)) {
          this.crashed = true;
          throw new Error(`SIMULATED_PROCESS_CRASH_${this.boundary.toUpperCase()}_BEFORE_CAS`);
        }
        return next;
      });
    }
    const next = super.compareAndSwapV3(expectedRevision, baton, update);
    if (!this.crashed && this.matches(next)) {
      this.crashed = true;
      throw new Error(`SIMULATED_PROCESS_CRASH_${this.boundary.toUpperCase()}_AFTER_CAS`);
    }
    return next;
  }
}

class PhaseCrashStore extends InstallationLifecycleStore {
  private crashed = false;
  constructor(
    path: string,
    private readonly target: PackagePhase,
  ) {
    super(path);
  }
  override compareAndSwapV3(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3,
  ): InstallationLifecyclePayloadV3 {
    const next = super.compareAndSwapV3(expectedRevision, baton, update);
    const operation = next.coordinatorPayload.currentOperation;
    if (!this.crashed && operation?.kind === 'PACKAGE_UPGRADE' && operation.phasePayload.phase === this.target) {
      this.crashed = true;
      throw new Error(`SIMULATED_PROCESS_CRASH_AFTER_${this.target}`);
    }
    return next;
  }
}

class OwnedService implements CoreServiceController {
  readonly serviceKind = process.platform === 'win32' ? ('windows-task' as const) : ('macos-launch-agent' as const);
  readonly serviceId = 'com.sapilume.package-upgrade-test';
  readonly definitionPath: string;
  constructor(root: string) {
    this.definitionPath = join(root, 'control', 'package-service');
  }
  renderDefinition(): string {
    return 'stable-package-service';
  }
  readInstalledDefinition(): string {
    return 'stable-package-service';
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

const serviceDescriptor: CoreServiceDescriptor = {
  programArguments: [],
  environment: {},
  stdoutPath: '',
  stderrPath: '',
};

function advanceToTargetIntent(store: InstallationLifecycleStore, baton: InstallationLifecycleLockBaton): string {
  let stable = readStableLauncherStoreFile(store.path);
  for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET'] as const) {
    stable = writeStableLauncherStoreFile(
      store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition,
        nowMs: Date.now(),
      }),
      baton,
    );
  }
  const attemptId = randomUUID();
  writeStableLauncherStoreFile(
    store.path,
    stable.launcherControl.storeRevision,
    applyStableLauncherTransition({
      control: stable.launcherControl,
      transition: 'WRITE_TARGET_INTENT',
      nowMs: Date.now(),
      attemptId,
    }),
    baton,
  );
  return attemptId;
}

async function withCrashAfterFinalizingCas(operation: () => Promise<void>): Promise<void> {
  const prototype = InstallationLifecycleStore.prototype;
  const original = prototype.compareAndSwapV3;
  let crashed = false;
  prototype.compareAndSwapV3 = function compareAndSwapV3WithCrash(
    this: InstallationLifecycleStore,
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3,
  ): InstallationLifecyclePayloadV3 {
    const next = original.call(this, expectedRevision, baton, update);
    const current = next.coordinatorPayload.currentOperation;
    if (!crashed && current?.kind === 'PACKAGE_UPGRADE' && current.phasePayload.phase === 'FINALIZING') {
      crashed = true;
      throw new Error('SIMULATED_PROCESS_CRASH_AFTER_FINALIZING_CAS');
    }
    return next;
  };
  try {
    await operation();
  } finally {
    prototype.compareAndSwapV3 = original;
  }
}

describe('trusted package upgrade crash recovery', () => {
  const preRestartPhases = [
    'PREFLIGHT',
    'PACKAGE_VERIFYING',
    'BARRIER_DRAINING',
    'BACKUP_VERIFYING',
    'CANDIDATE_MATERIALIZING',
    'CANDIDATE_MIGRATING',
    'CANDIDATE_ATTESTING',
    'QUARANTINE_READY',
    'ACTIVATING',
  ] as const satisfies readonly PackagePhase[];

  for (const phase of preRestartPhases) {
    it(`recovers a real process boundary after ${phase} from the durable owner`, async () => {
      if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64'))
        throw new Error('platform is outside the F contract');
      const created = mkdtempSync(join(tmpdir(), `sapilume-package-${phase.toLowerCase()}-crash-`));
      roots.push(created);
      const scenario = createPackageUpgradeScenario(created);
      const crashStore = new PhaseCrashStore(scenario.store.path, phase);
      await expect(
        runIsolatedPackageUpgrade({
          ...scenario.input,
          store: crashStore,
          isolationRoot: scenario.installationRoot,
          isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
        }),
      ).rejects.toThrow(`SIMULATED_PROCESS_CRASH_AFTER_${phase}`);
      const crashedOperation = scenario.store.readV3()!.coordinatorPayload.currentOperation;
      expect(crashedOperation).toMatchObject({ kind: 'PACKAGE_UPGRADE', phasePayload: { phase } });
      if (crashedOperation?.kind !== 'PACKAGE_UPGRADE') throw new Error('package operation disappeared');
      const rollbackJournal = join(scenario.input.backupRoot, `.sapilume-package-snapshot-${crashedOperation.operationId}.db-journal`);
      if (phase === 'BACKUP_VERIFYING' && process.platform === 'win32') {
        secureNativeFiles.ensureOwnerOnlyDirectory(scenario.input.backupRoot);
        writeFileSync(rollbackJournal, 'crash journal');
        secureNativeFiles.sealWindowsOwnerOnlyPath(rollbackJournal, false);
      }
      const prepared = await runIsolatedPackageUpgrade({
        ...scenario.input,
        isolationRoot: scenario.installationRoot,
        isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
      });
      scenario.liveDatabase.close();
      const resumable = ['CANDIDATE_ATTESTING', 'QUARANTINE_READY', 'ACTIVATING'].includes(phase);
      expect(prepared.operationId === crashedOperation.operationId).toBe(resumable);
      if (phase === 'BACKUP_VERIFYING' && process.platform === 'win32') expect(existsSync(rollbackJournal)).toBe(false);
      expect(readdirSync(join(scenario.installationRoot, 'generations', 'executable')).sort()).toEqual(
        [scenario.previousExecutableGenerationId, prepared.targetPair.executableGenerationId].sort(),
      );
      expect(readdirSync(join(scenario.installationRoot, 'generations', 'data')).sort()).toEqual(
        [scenario.previousDataGenerationId, prepared.targetPair.dataGenerationId].sort(),
      );
      scenario.baton.release();
    }, 30_000);
  }

  for (const boundary of ['migrate', 'attest'] as const) {
    for (const timing of ['BEFORE_CAS', 'AFTER_CAS'] as const) {
      it(`recovers ${boundary} child success ${timing.toLowerCase()} without guessing or orphaning a pair`, async () => {
        if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64'))
          throw new Error('platform is outside the F contract');
        const created = mkdtempSync(join(tmpdir(), `sapilume-package-${boundary}-crash-`));
        roots.push(created);
        const scenario = createPackageUpgradeScenario(created);
        const crashStore = new ReceiptCrashStore(scenario.store.path, boundary, timing);
        const isolated = {
          ...scenario.input,
          store: crashStore,
          isolationRoot: scenario.installationRoot,
          isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
        };
        await expect(runIsolatedPackageUpgrade(isolated)).rejects.toThrow(`SIMULATED_PROCESS_CRASH_${boundary.toUpperCase()}_${timing}`);
        const crashed = scenario.store.readV3()!;
        const crashedOperation = crashed.coordinatorPayload.currentOperation;
        expect(crashedOperation?.kind).toBe('PACKAGE_UPGRADE');
        if (crashedOperation?.kind !== 'PACKAGE_UPGRADE') throw new Error('package operation disappeared');
        expect(crashedOperation.phasePayload.candidateReceipts[boundary] !== null).toBe(timing === 'AFTER_CAS');

        const prepared = await runIsolatedPackageUpgrade({
          ...scenario.input,
          isolationRoot: scenario.installationRoot,
          isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
        });
        scenario.liveDatabase.close();
        const uncertainMigration = boundary === 'migrate' && timing === 'BEFORE_CAS';
        expect(prepared.operationId === crashedOperation.operationId).toBe(!uncertainMigration);
        expect(scenario.store.readV3()).toMatchObject({
          launcherControl: {
            applicationBarrier: { mode: 'CLOSED' },
            installationState: { mode: 'ACTIVE', activePair: { pairId: scenario.previousPairId } },
            launcherView: { activationPhase: 'PREPARED', targetPair: { pairId: prepared.targetPair.pairId } },
          },
          coordinatorPayload: { currentOperation: { operationId: prepared.operationId, kind: 'PACKAGE_UPGRADE' } },
        });
        expect(readdirSync(join(scenario.installationRoot, 'generations', 'executable')).sort()).toEqual(
          [scenario.previousExecutableGenerationId, prepared.targetPair.executableGenerationId].sort(),
        );
        expect(readdirSync(join(scenario.installationRoot, 'generations', 'data')).sort()).toEqual(
          [scenario.previousDataGenerationId, prepared.targetPair.dataGenerationId].sort(),
        );
        scenario.baton.release();
      }, 30_000);
    }
  }

  it('resumes target FINALIZING after the activation receipt CAS and performs manifest-last cleanup once', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-package-finalizing-crash-'));
    roots.push(created);
    const scenario = createPackageUpgradeScenario(created);
    const prepared = await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    scenario.liveDatabase.close();
    const attemptId = advanceToTargetIntent(scenario.store, scenario.baton);
    const service = new OwnedService(scenario.installationRoot);
    await expect(
      withCrashAfterFinalizingCas(async () => {
        await attestStableCoreActivation({
          storePath: scenario.store.path,
          generationsRoot: join(scenario.installationRoot, 'generations'),
          backupRoot: scenario.input.backupRoot,
          baton: scenario.baton,
          pair: prepared.targetPair,
          launchAttemptToken: attemptId,
          uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
          nowMs: Date.now(),
          service,
          serviceDescriptor,
        });
      }),
    ).rejects.toThrow('SIMULATED_PROCESS_CRASH_AFTER_FINALIZING_CAS');
    expect(scenario.store.readV3()).toMatchObject({
      launcherControl: {
        applicationBarrier: { mode: 'CLOSED' },
        launcherView: null,
        operationControl: { status: 'RUNNING' },
      },
      coordinatorPayload: {
        currentOperation: { operationId: prepared.operationId, phasePayload: { phase: 'FINALIZING' } },
      },
    });
    const interrupted = scenario.store.readV3()!;
    const interruptedOperation = interrupted.coordinatorPayload.currentOperation;
    if (
      interruptedOperation?.kind !== 'PACKAGE_UPGRADE' ||
      interruptedOperation.phasePayload.operationArtifact === null ||
      interruptedOperation.phasePayload.backupReceipt === null
    )
      throw new Error('finalizing artifact context disappeared');
    // Simulate a hard crash after owner cleanup and after the first immutable
    // artifact entries were removed, but before manifest-last root deletion.
    rmSync(scenario.previousDataDir, { recursive: true });
    rmSync(scenario.previousExecutableRoot, { recursive: true });
    rmSync(join(scenario.input.backupRoot, interruptedOperation.phasePayload.backupReceipt.backupRelative));
    rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'facts.scj1'));
    rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'executable-inventory.scj1'));
    expect(
      lifecycleOperationArtifactState({
        descriptor: interruptedOperation.phasePayload.operationArtifact,
        operationId: interruptedOperation.operationId,
        kind: interruptedOperation.kind,
        operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
      }),
    ).toBe('CLEANING');
    await attestStableCoreActivation({
      storePath: scenario.store.path,
      generationsRoot: join(scenario.installationRoot, 'generations'),
      backupRoot: scenario.input.backupRoot,
      baton: scenario.baton,
      pair: prepared.targetPair,
      launchAttemptToken: null,
      uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
      nowMs: Date.now(),
      service,
      serviceDescriptor,
    });
    expect(scenario.store.readV3()).toMatchObject({
      launcherControl: { applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_ACTIVE' }, operationControl: null },
      coordinatorPayload: { currentOperation: null },
    });
    expect(readdirSync(join(scenario.installationRoot, 'generations', 'executable'))).toEqual([prepared.targetPair.executableGenerationId]);
    expect(readdirSync(join(scenario.installationRoot, 'generations', 'data'))).toEqual([prepared.targetPair.dataGenerationId]);
    scenario.baton.release();
  }, 30_000);

  it('resumes rollback FINALIZING after previous-pair attestation and removes only the rejected target', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-package-rollback-finalizing-crash-'));
    roots.push(created);
    const scenario = createPackageUpgradeScenario(created);
    const prepared = await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    scenario.liveDatabase.close();
    advanceToTargetIntent(scenario.store, scenario.baton);
    let stable = readStableLauncherStoreFile(scenario.store.path);
    for (const transition of ['HANDLE_TARGET_HARD_CRASH', 'SWITCH_TO_PREVIOUS'] as const) {
      stable = writeStableLauncherStoreFile(
        scenario.store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: stable.launcherControl,
          transition,
          nowMs: Date.now(),
        }),
        scenario.baton,
      );
    }
    const rollbackAttempt = randomUUID();
    writeStableLauncherStoreFile(
      scenario.store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition: 'WRITE_PREVIOUS_INTENT',
        nowMs: Date.now(),
        attemptId: rollbackAttempt,
      }),
      scenario.baton,
    );
    const service = new OwnedService(scenario.installationRoot);
    await expect(
      withCrashAfterFinalizingCas(async () => {
        await attestStableCoreActivation({
          storePath: scenario.store.path,
          generationsRoot: join(scenario.installationRoot, 'generations'),
          backupRoot: scenario.input.backupRoot,
          baton: scenario.baton,
          pair: scenario.previousPair,
          launchAttemptToken: rollbackAttempt,
          uiRoot: join(scenario.previousPair.executableRoot, scenario.previousPair.uiRootRelative),
          nowMs: Date.now(),
          service,
          serviceDescriptor,
        });
      }),
    ).rejects.toThrow('SIMULATED_PROCESS_CRASH_AFTER_FINALIZING_CAS');
    const interrupted = scenario.store.readV3()!;
    const interruptedOperation = interrupted.coordinatorPayload.currentOperation;
    expect(interrupted).toMatchObject({
      launcherControl: {
        applicationBarrier: { mode: 'CLOSED' },
        installationState: { mode: 'ACTIVE', activePair: { pairId: scenario.previousPair.pairId } },
        launcherView: null,
        operationControl: { status: 'ROLLED_BACK' },
      },
      coordinatorPayload: { currentOperation: { phasePayload: { phase: 'FINALIZING', activationReceipt: null } } },
    });
    if (
      interruptedOperation?.kind !== 'PACKAGE_UPGRADE' ||
      interruptedOperation.phasePayload.operationArtifact === null ||
      interruptedOperation.phasePayload.backupReceipt === null
    )
      throw new Error('rollback finalizing context disappeared');
    rmSync(prepared.targetPair.dataDir, { recursive: true });
    rmSync(prepared.targetPair.executableRoot, { recursive: true });
    rmSync(join(scenario.input.backupRoot, interruptedOperation.phasePayload.backupReceipt.backupRelative));
    rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'facts.scj1'));
    rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'executable-inventory.scj1'));
    expect(
      lifecycleOperationArtifactState({
        descriptor: interruptedOperation.phasePayload.operationArtifact,
        operationId: interruptedOperation.operationId,
        kind: interruptedOperation.kind,
        operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
      }),
    ).toBe('CLEANING');
    await attestStableCoreActivation({
      storePath: scenario.store.path,
      generationsRoot: join(scenario.installationRoot, 'generations'),
      backupRoot: scenario.input.backupRoot,
      baton: scenario.baton,
      pair: scenario.previousPair,
      launchAttemptToken: null,
      uiRoot: join(scenario.previousPair.executableRoot, scenario.previousPair.uiRootRelative),
      nowMs: Date.now(),
      service,
      serviceDescriptor,
    });
    expect(scenario.store.readV3()).toMatchObject({
      launcherControl: {
        applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_UPGRADE_ROLLED_BACK' },
        installationState: { mode: 'ACTIVE', activePair: { pairId: scenario.previousPair.pairId } },
        operationControl: null,
      },
      coordinatorPayload: { currentOperation: null },
    });
    expect(readdirSync(join(scenario.installationRoot, 'generations', 'executable'))).toEqual([scenario.previousExecutableGenerationId]);
    expect(readdirSync(join(scenario.installationRoot, 'generations', 'data'))).toEqual([scenario.previousDataGenerationId]);
    scenario.baton.release();
  }, 30_000);
});
