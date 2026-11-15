import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { highestAvailableMigrationVersion, runMigrations } from '../src/adapters/sqlite/migrations.js';
import { developmentExecutableContract } from '../src/composition/development-executable-contract.js';
import { rootIdentityV1 } from '../src/composition/fs-target-discipline.js';
import type { InstallationLifecyclePayloadV3 } from '../src/composition/installation-lifecycle-contract.js';
import { ActivePairSchema } from '../src/composition/installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from '../src/composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from '../src/composition/installation-lifecycle-store.js';
import { attestStableCoreActivation } from '../src/composition/lifecycle-activation.js';
import { materializeVerifiedSapkg01, runPackageCandidateAttestation } from '../src/composition/package-candidate.js';
import { readVerifiedSapkg01 } from '../src/composition/package-format.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from '../src/composition/stable-launcher-files.js';
import { applyStableLauncherTransition } from '../src/composition/stable-launcher-store.js';
import { canonicalJsonScj1 } from '../src/support/canonical-json.js';
import { runAllCleanups } from '../src/support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../src/test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../src/test-support/package-upgrade-scenario.js';
import { readSapkgTestFiles, type SapkgTestFile, writeSapkgTestPackage } from '../src/test-support/sapkg-test-package.js';
import { removeInstallationFixtureRootGate } from '../src/test-support/temporary-installation-root.js';

const roots: string[] = [];
const databases = new Set<ReturnType<typeof openDatabase>>();
const batons: InstallationLifecycleLockBaton[] = [];
const PACKAGE_PERFORMANCE_BUDGETS = Object.freeze(
  process.platform === 'win32'
    ? {
        packageVerifyMs: 1_000,
        packageMaterializeMs: 9_500,
        candidateMigrationMs: 5_000,
        candidateAttestationMs: 5_000,
        candidatePreparationMs: 10_000,
        rssDeltaBytes: 256 * 1024 * 1024,
      }
    : {
        packageVerifyMs: 1_000,
        packageMaterializeMs: 8_000,
        candidateMigrationMs: 5_000,
        candidateAttestationMs: 5_000,
        candidatePreparationMs: 10_000,
        rssDeltaBytes: 256 * 1024 * 1024,
      },
);
const PACKAGE_PERFORMANCE_BUDGET_RATIONALE =
  process.platform === 'win32'
    ? [
        'Five locked Node 24 Windows x64 samples after removing redundant native identity and DACL reopenings measured',
        'materialization at 7370.557-7392.150 ms and complete candidate preparation at 7958.728-7986.438 ms;',
        'the Windows ratchet retains bounded filesystem and security-provider jitter',
        'without changing the 1000-file fsync or security denominator.',
      ].join(' ')
    : [
        'The frozen Darwin arm64 ratchet measured 1000 independently fsynced files at 6.29 s;',
        'its original materialization and candidate-preparation budgets remain unchanged.',
      ].join(' ');
const CLOSED_BARRIER_DOWNTIME_BUDGET_MS = 15_000;
afterEach(() => {
  if (process.platform === 'win32') {
    const ownedDatabases = [...databases];
    databases.clear();
    runAllCleanups('package performance fixture cleanup failed', [
      ...ownedDatabases.map((database) => () => database.close()),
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
const invalid = (detail: string): Error => new Error(detail);

class BarrierTimingStore extends InstallationLifecycleStore {
  closedAt: number | null = null;
  override compareAndSwapV3(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3,
  ): InstallationLifecyclePayloadV3 {
    const next = super.compareAndSwapV3(expectedRevision, baton, update);
    if (this.closedAt === null && next.launcherControl.applicationBarrier.mode === 'CLOSED') this.closedAt = performance.now();
    return next;
  }
}

class PerformanceService implements CoreServiceController {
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

describe('P2-06F package upgrade performance', () => {
  it('keeps a 1000-entry authenticated package and real candidate migration bounded', async () => {
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64')) return;
    const created = mkdtempSync(join(tmpdir(), 'sapilume-package-performance-'));
    roots.push(created);
    const installation = realpathSync.native(created);
    const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const productionFiles = readSapkgTestFiles(join(repoRoot, 'apps', 'core', 'dist', 'development-executable'));
    const filler: SapkgTestFile[] = Array.from({ length: 1_000 - productionFiles.length }, (_, index) => ({
      path: `performance/item-${String(index).padStart(4, '0')}.bin`,
      content: Buffer.alloc(256, index % 251),
      modeClass: 'REGULAR_0644',
    }));
    const files = [...productionFiles, ...filler];
    expect(files).toHaveLength(1_000);
    const contract = developmentExecutableContract({
      platform: process.platform,
      arch: process.arch,
      files: files.map(({ path, content, modeClass }) => ({
        path,
        bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        modeClass,
      })),
    });
    const packageRoot = join(installation, 'package');
    mkdirSync(packageRoot, { mode: 0o700 });
    const schemaVersion = highestAvailableMigrationVersion(defaultMigrationsDir);
    const built = writeSapkgTestPackage({
      root: packageRoot,
      files,
      manifest: {
        platform: process.platform,
        arch: process.arch,
        buildIdentity: contract.buildIdentity,
        uiRootRelative: 'control-center',
        databaseSchema: { family: 'sapilume-global-v1', inputMin: schemaVersion, inputMax: schemaVersion, output: schemaVersion },
        migrationPlan: {
          schema: 'SAPKG_MIGRATION_PLAN_V1',
          family: 'sapilume-global-v1',
          inputMin: schemaVersion,
          inputMax: schemaVersion,
          output: schemaVersion,
          steps: [],
        },
      },
    });
    const rssBefore = process.memoryUsage().rss;
    const verifyStarted = performance.now();
    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });
    const packageVerifyMs = performance.now() - verifyStarted;
    const executableGenerationId = randomUUID();
    const materializeStarted = performance.now();
    const executable = await materializeVerifiedSapkg01({
      packagePath: built.packagePath,
      verifiedPackage: verified,
      executableGenerationsRoot: join(installation, 'generations', 'executable'),
      executableGenerationId,
    });
    const packageMaterializeMs = performance.now() - materializeStarted;
    const dataGenerationId = randomUUID();
    const dataDir = join(installation, 'generations', 'data', dataGenerationId);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    if (process.platform === 'win32') databases.add(database);
    runMigrations(database, defaultMigrationsDir);
    const activePairBindingId = randomBytes(32).toString('hex');
    database.run(
      `INSERT INTO app_installations
      (installation_id, control_center_port, created_at_ms, data_generation_id, active_pair_binding_id)
      VALUES (?, ?, ?, ?, ?)`,
      randomUUID(),
      43119,
      1,
      randomUUID(),
      activePairBindingId,
    );
    database.disableWriteAheadLog();
    database.close();
    databases.delete(database);
    const pair = ActivePairSchema.parse({
      pairId: randomUUID(),
      executableGenerationId,
      dataGenerationId,
      activePairBindingId,
      executableRoot: executable.root,
      executableRootIdentity: executable.rootIdentity,
      dataDir,
      dataDirIdentity: rootIdentityV1(dataDir, invalid, process.platform),
      entrypointRelative: built.manifest.entrypointRelative,
      entrypointDigest: built.manifest.entries.find(({ path }) => path === built.manifest.entrypointRelative)!.sha256,
      uiRootRelative: built.manifest.uiRootRelative,
      executableInventoryDigest: executable.inventoryDigest,
      buildIdentity: built.manifest.buildIdentity,
      provenance: 'TEST_SIGNED_ISOLATED',
      platform: process.platform,
      arch: process.arch,
      schemaFamily: built.manifest.databaseSchema.family,
      schemaVersion: built.manifest.databaseSchema.output,
      restoreEpoch: 0,
    });
    const isolatedTempRoot = join(installation, 'candidate-temp');
    mkdirSync(isolatedTempRoot, { mode: 0o700 });
    const stableRuntimeNodePath = join(
      repoRoot,
      '.sapilume-toolchains',
      `node-v24.19.0-pnpm-10.30.3-${process.platform}-${process.arch}`,
      'runtime',
      process.platform === 'win32' ? 'node.exe' : 'bin/node',
    );
    const operationId = randomUUID();
    const migrationPlanDigest = createHash('sha256')
      .update(Buffer.from(canonicalJsonScj1(built.manifest.migrationPlan), 'utf8'))
      .digest('hex');
    const candidateEntry = built.manifest.entries.find(({ path }) => path === built.manifest.candidateAttestationEntrypointRelative)!;
    const common = {
      stableRuntimeNodePath,
      isolatedTempRoot,
      operationId,
      pair,
      packageDigest: verified.packageDigest,
      migrationPlanDigest,
      candidateAttestationEntrypointRelative: built.manifest.candidateAttestationEntrypointRelative,
      candidateAttestationEntrypointDigest: candidateEntry.sha256,
    };
    const migrateStarted = performance.now();
    await runPackageCandidateAttestation({
      ...common,
      phase: 'MIGRATE',
      challenge: randomBytes(32).toString('base64url'),
    });
    const candidateMigrationMs = performance.now() - migrateStarted;
    const attestStarted = performance.now();
    await runPackageCandidateAttestation({
      ...common,
      phase: 'ATTEST',
      challenge: randomBytes(32).toString('base64url'),
    });
    const candidateAttestationMs = performance.now() - attestStarted;
    const receipt = {
      schema: 'P2_06F_PACKAGE_PERFORMANCE_V1',
      platform: process.platform,
      arch: process.arch,
      corpus: files.length,
      packageBytes: verified.packageBytes,
      packageVerifyMs,
      packageMaterializeMs,
      candidateMigrationMs,
      candidateAttestationMs,
      candidatePreparationMs: packageMaterializeMs + candidateMigrationMs + candidateAttestationMs,
      rssDeltaBytes: Math.max(0, process.memoryUsage().rss - rssBefore),
      thresholds: PACKAGE_PERFORMANCE_BUDGETS,
      thresholdRationale: PACKAGE_PERFORMANCE_BUDGET_RATIONALE,
    };
    console.log(JSON.stringify(receipt));
    expect(receipt.packageVerifyMs).toBeLessThanOrEqual(PACKAGE_PERFORMANCE_BUDGETS.packageVerifyMs);
    expect(receipt.packageMaterializeMs).toBeLessThanOrEqual(PACKAGE_PERFORMANCE_BUDGETS.packageMaterializeMs);
    expect(receipt.candidateMigrationMs).toBeLessThanOrEqual(PACKAGE_PERFORMANCE_BUDGETS.candidateMigrationMs);
    expect(receipt.candidateAttestationMs).toBeLessThanOrEqual(PACKAGE_PERFORMANCE_BUDGETS.candidateAttestationMs);
    expect(receipt.candidatePreparationMs).toBeLessThanOrEqual(PACKAGE_PERFORMANCE_BUDGETS.candidatePreparationMs);
    expect(receipt.rssDeltaBytes).toBeLessThanOrEqual(PACKAGE_PERFORMANCE_BUDGETS.rssDeltaBytes);
  }, 30_000);

  it('bounds the full 1000-entry CLOSED-barrier transaction through terminal activation', async () => {
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64')) return;
    const created = mkdtempSync(join(tmpdir(), 'sapilume-package-downtime-'));
    roots.push(created);
    const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const productionFiles = readSapkgTestFiles(join(repoRoot, 'apps', 'core', 'dist', 'development-executable'));
    const packageFiles: SapkgTestFile[] = [
      ...productionFiles,
      ...Array.from({ length: 1_000 - productionFiles.length }, (_, index) => ({
        path: `performance/full-${String(index).padStart(4, '0')}.bin`,
        content: Buffer.alloc(256, index % 251),
        modeClass: 'REGULAR_0644' as const,
      })),
    ];
    expect(packageFiles).toHaveLength(1_000);
    const scenario = createPackageUpgradeScenario(created, { packageFiles });
    if (process.platform === 'win32') {
      databases.add(scenario.liveDatabase);
      batons.push(scenario.baton);
    }
    const timingStore = new BarrierTimingStore(scenario.store.path);
    const prepared = await runIsolatedPackageUpgrade({
      ...scenario.input,
      store: timingStore,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    scenario.liveDatabase.close();
    databases.delete(scenario.liveDatabase);
    let stable = readStableLauncherStoreFile(scenario.store.path);
    for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET'] as const) {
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
    const attemptId = randomUUID();
    writeStableLauncherStoreFile(
      scenario.store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition: 'WRITE_TARGET_INTENT',
        nowMs: Date.now(),
        attemptId,
      }),
      scenario.baton,
    );
    await attestStableCoreActivation({
      storePath: scenario.store.path,
      generationsRoot: join(scenario.installationRoot, 'generations'),
      backupRoot: scenario.input.backupRoot,
      baton: scenario.baton,
      pair: prepared.targetPair,
      launchAttemptToken: attemptId,
      uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
      nowMs: Date.now(),
      service: new PerformanceService(scenario.installationRoot),
      serviceDescriptor,
    });
    if (timingStore.closedAt === null) throw new Error('CLOSED barrier was not observed at its owner CAS');
    const closedBarrierDowntimeMs = performance.now() - timingStore.closedAt;
    console.log(
      JSON.stringify({
        schema: 'P2_06F_PACKAGE_DOWNTIME_V1',
        platform: process.platform,
        arch: process.arch,
        corpus: packageFiles.length,
        closedBarrierDowntimeMs,
        thresholdMs: CLOSED_BARRIER_DOWNTIME_BUDGET_MS,
      }),
    );
    expect(closedBarrierDowntimeMs).toBeLessThanOrEqual(CLOSED_BARRIER_DOWNTIME_BUDGET_MS);
    expect(scenario.store.readV3()).toMatchObject({ launcherControl: { applicationBarrier: { mode: 'OPEN' } } });
    scenario.baton.release();
  }, 30_000);
});
