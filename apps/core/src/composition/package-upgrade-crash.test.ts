import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { cleanupAndRethrow, productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import type { InstallationLifecyclePayloadV3 } from './installation-lifecycle-contract.js';
import { PackageUpgradeFactsV4Schema } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { attestStableCoreActivation } from './lifecycle-activation.js';
import { lifecycleOperationArtifactState, readLifecycleOperationEntry, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { removeLifecycleExecutable } from './lifecycle-owned-artifact-cleanup.js';
import * as packageCandidate from './package-candidate.js';
import { abortPackageUpgradeBeforeActivation } from './package-upgrade-activation.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';

const roots: string[] = [];
const scenarios: Array<ReturnType<typeof createPackageUpgradeScenario>> = [];

function scenarioAt(root: string): ReturnType<typeof createPackageUpgradeScenario> {
  const scenario = createPackageUpgradeScenario(root);
  scenarios.push(scenario);
  return scenario;
}

afterEach(() => {
  productionResourceCleanupPolicy.run('package crash fixture cleanup failed', [
    ...scenarios.splice(0).flatMap((scenario) => [
      () => {
        if (scenario.liveDatabase.isOpen) scenario.liveDatabase.close();
      },
      () => {
        if (scenario.baton.isHeld()) scenario.baton.release();
      },
    ]),
    ...roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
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
  it.skipIf(process.platform !== 'win32').each(['initial', 'resumed', 'state-write-failure'] as const)(
    'retains failed candidate state and artifacts after unconfirmed termination during %s preparation',
    async (entry) => {
      const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-unconfirmed-'), roots);
      const scenario = scenarioAt(created);
      const isolated = {
        ...scenario.input,
        isolationRoot: scenario.installationRoot,
        isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
      };
      let candidate: MockInstance<typeof packageCandidate.runPackageCandidateAttestation> | undefined;
      try {
        if (entry !== 'initial') {
          await expect(
            runIsolatedPackageUpgrade({
              ...isolated,
              store: new ReceiptCrashStore(scenario.store.path, 'migrate', 'AFTER_CAS'),
            }),
          ).rejects.toThrow('SIMULATED_PROCESS_CRASH_MIGRATE_AFTER_CAS');
        }
        // Inject only the candidate owner's failure result. Process termination itself
        // is proved by the candidate lifecycle tests, not by this coordinator test.
        const failure = new Error('PACKAGE_CANDIDATE_TERMINATION_UNCONFIRMED');
        candidate = vi.spyOn(packageCandidate, 'runPackageCandidateAttestation').mockRejectedValue(failure);
        if (entry === 'state-write-failure') {
          const stateFailure = new Error('SIMULATED_REPAIR_REQUIRED_CAS_FAILURE');
          const compareAndSwap = InstallationLifecycleStore.prototype.compareAndSwapV3;
          const write = vi.spyOn(InstallationLifecycleStore.prototype, 'compareAndSwapV3').mockImplementation(function (
            this: InstallationLifecycleStore,
            expected,
            baton,
            update,
          ) {
            return compareAndSwap.call(this, expected, baton, (current) => {
              const next = update(current);
              if (next.launcherControl.operationControl?.status === 'FAILED') throw stateFailure;
              return next;
            });
          });
          try {
            await expect(runIsolatedPackageUpgrade(isolated)).rejects.toMatchObject({
              name: 'AggregateError',
              errors: [failure, stateFailure],
            });
            expect(candidate).toHaveBeenCalledTimes(1);
            expect(scenario.store.readV3()).toMatchObject({
              launcherControl: { operationControl: { status: 'RUNNING' }, applicationBarrier: { mode: 'CLOSED' } },
              coordinatorPayload: { currentOperation: { phasePayload: { phase: 'CANDIDATE_ATTESTING' } } },
            });
          } finally {
            write.mockRestore();
          }
          return;
        }
        await expect(runIsolatedPackageUpgrade(isolated)).rejects.toBe(failure);
        const failed = scenario.store.readV3()!;
        expect(failed).toMatchObject({
          launcherControl: {
            operationalHealth: 'REPAIR_REQUIRED',
            applicationBarrier: { mode: 'CLOSED' },
            operationControl: { status: 'FAILED' },
          },
          coordinatorPayload: {
            currentOperation: {
              kind: 'PACKAGE_UPGRADE',
              phasePayload: { phase: entry === 'initial' ? 'CANDIDATE_MIGRATING' : 'CANDIDATE_ATTESTING' },
            },
          },
        });
        const artifactPaths = [isolated.operationsRoot, isolated.executableGenerationsRoot, isolated.dataGenerationsRoot, isolated.backupRoot];
        const entries = artifactPaths.map((path) => readdirSync(path, { recursive: true }).sort());
        await expect(runIsolatedPackageUpgrade(isolated)).rejects.toThrow('failed package operation requires repair');
        await expect(
          abortPackageUpgradeBeforeActivation({
            storePath: scenario.store.path,
            generationsRoot: dirname(isolated.dataGenerationsRoot),
            backupRoot: isolated.backupRoot,
            baton: scenario.baton,
            nowMs: Date.now(),
          }),
        ).rejects.toThrow('failed package operation cannot remove candidate artifacts');
        expect(candidate).toHaveBeenCalledTimes(1);
        expect(scenario.store.readV3()).toEqual(failed);
        expect(artifactPaths.map((path) => readdirSync(path, { recursive: true }).sort())).toEqual(entries);
      } finally {
        productionResourceCleanupPolicy.run('package candidate crash fixture cleanup failed', [
          () => candidate?.mockRestore(),
          () => scenario.liveDatabase.close(),
          () => scenario.baton.release(),
        ]);
      }
    },
    30_000,
  );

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

  it('preserves the pending operation when presented with a package with trailing bytes', async () => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-untrusted-resume-'), roots);
    const scenario = scenarioAt(root);
    const isolated = {
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    };
    const store = new PhaseCrashStore(scenario.store.path, 'PREFLIGHT');
    await expect(runIsolatedPackageUpgrade({ ...isolated, store })).rejects.toThrow('SIMULATED_PROCESS_CRASH_AFTER_PREFLIGHT');
    const before = readFileSync(store.path);
    const tampered = join(scenario.packageRoot, 'tampered.sapkg');
    writeFileSync(tampered, Buffer.concat([readFileSync(isolated.packagePath), Buffer.of(0)]), { mode: 0o600 });
    await expect(runIsolatedPackageUpgrade({ ...isolated, packagePath: tampered })).rejects.toThrow('authenticated EOF or physical EOF is invalid');
    expect(readFileSync(store.path).equals(before)).toBe(true);
  });

  for (const phase of preRestartPhases) {
    it(`recovers a real process boundary after ${phase} from the durable owner`, async () => {
      if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64'))
        throw new Error('platform is outside the F contract');
      const created = createInstallationFixtureRoot(join(tmpdir(), `sapilume-package-${phase.toLowerCase()}-crash-`), roots);
      const scenario = scenarioAt(created);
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
        const created = createInstallationFixtureRoot(join(tmpdir(), `sapilume-package-${boundary}-crash-`), roots);
        const scenario = scenarioAt(created);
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

  it.each(process.platform === 'win32' ? ['entry-prefix', 'manifest-last'] : ['entry-prefix'])(
    'resumes target FINALIZING after the activation receipt CAS and performs manifest-last cleanup once (%s)',
    async (crashEdge) => {
      const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-finalizing-crash-'), roots);
      const scenario = scenarioAt(created);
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
      rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'executable-inventory.scj1'));
      expect(
        lifecycleOperationArtifactState({
          descriptor: interruptedOperation.phasePayload.operationArtifact,
          operationId: interruptedOperation.operationId,
          kind: interruptedOperation.kind,
          operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
        }),
      ).toBe('CLEANING');
      rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'facts.scj1'));
      if (crashEdge === 'manifest-last') {
        const artifact = interruptedOperation.phasePayload.operationArtifact;
        for (const name of readdirSync(artifact.root)) {
          if (name !== 'manifest.scj1') rmSync(join(artifact.root, name), { recursive: true });
        }
        rmSync(artifact.manifestPath);
        expect(readdirSync(artifact.root)).toEqual([]);
        let cleanupState: ReturnType<typeof lifecycleOperationArtifactState> | undefined;
        expect(() => {
          cleanupState = lifecycleOperationArtifactState({
            descriptor: artifact,
            operationId: interruptedOperation.operationId,
            kind: interruptedOperation.kind,
            operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
          });
        }).not.toThrow();
        expect(cleanupState).toBe('CLEANING');
      }
      await expect(
        attestStableCoreActivation({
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
        }),
      ).resolves.toBe(true);
      expect(scenario.store.readV3()).toMatchObject({
        launcherControl: { applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_ACTIVE' }, operationControl: null },
        coordinatorPayload: { currentOperation: null },
      });
      expect(readdirSync(join(scenario.installationRoot, 'generations', 'executable'))).toEqual([prepared.targetPair.executableGenerationId]);
      expect(readdirSync(join(scenario.installationRoot, 'generations', 'data'))).toEqual([prepared.targetPair.dataGenerationId]);
      scenario.baton.release();
    },
    30_000,
  );

  it.each(process.platform === 'win32' ? ['target-prefix', 'target-removed', 'entry-prefix', 'manifest-last'] : ['entry-prefix'])(
    'resumes rollback FINALIZING after previous-pair attestation and removes only the rejected target (%s)',
    async (crashEdge) => {
      const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-rollback-finalizing-crash-'), roots);
      const scenario = scenarioAt(created);
      let databaseClosed = false;
      try {
        const prepared = await runIsolatedPackageUpgrade({
          ...scenario.input,
          isolationRoot: scenario.installationRoot,
          isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
        });
        scenario.liveDatabase.close();
        databaseClosed = true;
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
        if (crashEdge === 'target-prefix' || crashEdge === 'target-removed') {
          const artifactInput = {
            descriptor: interruptedOperation.phasePayload.operationArtifact,
            operationId: interruptedOperation.operationId,
            kind: interruptedOperation.kind,
            operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
          };
          const facts = PackageUpgradeFactsV4Schema.parse(readLifecycleOperationFacts(artifactInput));
          const inventory = readLifecycleOperationEntry({
            ...artifactInput,
            entryRef: facts.targetExecutableInventoryRef,
            contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
          });
          const layout = { generationsRoot: join(scenario.installationRoot, 'generations') };
          if (crashEdge === 'target-prefix') {
            let deletedOrdinal = 0;
            expect(() =>
              removeLifecycleExecutable(prepared.targetPair, inventory, layout, {
                nextOrdinal: 0,
                checkpoint: (nextOrdinal) => {
                  deletedOrdinal = nextOrdinal;
                  throw new Error('INJECTED_FAILURE_AFTER_TARGET_FILE_DELETE');
                },
              }),
            ).toThrow('INJECTED_FAILURE_AFTER_TARGET_FILE_DELETE');
            expect(deletedOrdinal).toBe(1);
            expect(existsSync(prepared.targetPair.executableRoot)).toBe(true);
          } else {
            removeLifecycleExecutable(prepared.targetPair, inventory, layout);
            expect(existsSync(prepared.targetPair.executableRoot)).toBe(false);
          }
          expect(existsSync(join(scenario.input.backupRoot, interruptedOperation.phasePayload.backupReceipt.backupRelative))).toBe(true);
          expect(
            lifecycleOperationArtifactState({
              descriptor: interruptedOperation.phasePayload.operationArtifact,
              operationId: interruptedOperation.operationId,
              kind: interruptedOperation.kind,
              operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
            }),
          ).toBe('INTACT');
        } else {
          rmSync(prepared.targetPair.executableRoot, { recursive: true });
          rmSync(join(scenario.input.backupRoot, interruptedOperation.phasePayload.backupReceipt.backupRelative));
          rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'executable-inventory.scj1'));
          expect(
            lifecycleOperationArtifactState({
              descriptor: interruptedOperation.phasePayload.operationArtifact,
              operationId: interruptedOperation.operationId,
              kind: interruptedOperation.kind,
              operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
            }),
          ).toBe('CLEANING');
          rmSync(join(interruptedOperation.phasePayload.operationArtifact.root, 'facts.scj1'));
        }
        if (crashEdge === 'manifest-last') {
          const artifact = interruptedOperation.phasePayload.operationArtifact;
          for (const name of readdirSync(artifact.root)) {
            if (name !== 'manifest.scj1') rmSync(join(artifact.root, name), { recursive: true });
          }
          rmSync(artifact.manifestPath);
          expect(readdirSync(artifact.root)).toEqual([]);
          expect(
            lifecycleOperationArtifactState({
              descriptor: artifact,
              operationId: interruptedOperation.operationId,
              kind: interruptedOperation.kind,
              operationsRoot: interrupted.coordinatorPayload.roots.operationsRoot,
            }),
          ).toBe('CLEANING');
        }
        await expect(
          attestStableCoreActivation({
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
          }),
        ).resolves.toBe(true);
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
        if (process.platform === 'win32') {
          expect(existsSync(interruptedOperation.phasePayload.operationArtifact.root)).toBe(false);
          expect(existsSync(join(scenario.input.backupRoot, interruptedOperation.phasePayload.backupReceipt.backupRelative))).toBe(false);
        }
        scenario.baton.release();
      } catch (error) {
        if (process.platform === 'win32') {
          cleanupAndRethrow(error, 'package rollback crash fixture cleanup failed', [
            () => {
              if (!databaseClosed) scenario.liveDatabase.close();
            },
            () => {
              if (scenario.baton.isHeld()) scenario.baton.release();
            },
          ]);
        }
        throw error;
      }
    },
    30_000,
  );
});
