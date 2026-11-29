import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { walkArtifactFilesV1 } from '../composition/artifact-tree.js';
import { developmentExecutableContract, developmentExecutablePaths } from '../composition/development-executable-contract.js';
import { rootIdentityV1 } from '../composition/fs-target-discipline.js';
import type { ActivePair } from '../composition/installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock, type InstallationLifecycleLockBaton } from '../composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from '../composition/installation-lifecycle-store.js';
import { nativeLockDurability } from '../composition/native-lock-durability.js';
import type { SapkgManifestV1 } from '../composition/package-format.js';
import type { prepareTrustedPackageUpgrade } from '../composition/package-upgrade.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from './installation-lifecycle-fixture.js';
import { readSapkgTestFiles, type SapkgTestFile, writeSapkgTestPackage } from './sapkg-test-package.js';

const invalid = (detail: string): Error => new Error(detail);

/** Complete isolated v2 installation plus a real signed build-1 package for crash/adverse tests. */
export function createPackageUpgradeScenario(
  createdRoot: string,
  options: {
    readonly writePreviousEntrypoint?: ((path: string, installationRoot: string) => void) | undefined;
    readonly packageFiles?: readonly SapkgTestFile[] | undefined;
    readonly initialMigrationVersion?: number | undefined;
    readonly candidateMigrationPlan?: SapkgManifestV1['migrationPlan'] | undefined;
  } = {},
): {
  readonly installationRoot: string;
  readonly store: InstallationLifecycleStore;
  readonly baton: InstallationLifecycleLockBaton;
  readonly liveDatabase: SqliteDatabase;
  readonly previousPairId: string;
  readonly previousExecutableGenerationId: string;
  readonly previousDataGenerationId: string;
  readonly previousExecutableRoot: string;
  readonly previousDataDir: string;
  readonly previousPair: ActivePair;
  readonly packageRoot: string;
  readonly packageFiles: readonly SapkgTestFile[];
  readonly builtPackage: ReturnType<typeof writeSapkgTestPackage>;
  readonly input: Parameters<typeof prepareTrustedPackageUpgrade>[0];
} {
  if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64'))
    throw new Error('platform is outside the F contract');
  const platform = process.platform;
  const arch = process.arch;
  const installationRoot = realpathSync.native(createdRoot);
  const controlRoot = join(installationRoot, 'control');
  mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  mkdirSync(join(controlRoot, 'launcher'), { recursive: true, mode: 0o700 });
  const previousLauncherContent = '// Sapilume previous stable launcher (isolated test fixture)\n';
  writeFileSync(join(controlRoot, 'launcher', 'sapilume-stable-launcher.cjs'), previousLauncherContent, { mode: 0o600 });
  const previousLauncherDigest = createHash('sha256').update(Buffer.from(previousLauncherContent, 'utf8')).digest('hex');
  let payload = lifecyclePayloadFixture(installationRoot, 'ACTIVE');
  if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
  const previous = payload.launcherControl.installationState.activePair;
  mkdirSync(join(previous.executableRoot, 'core'), { recursive: true, mode: 0o700 });
  mkdirSync(join(previous.executableRoot, 'control-center'), { recursive: true, mode: 0o700 });
  const previousEntrypoint = join(previous.executableRoot, 'core', 'main.mjs');
  if (options.writePreviousEntrypoint === undefined) writeFileSync(previousEntrypoint, 'export {}', { mode: 0o700 });
  else options.writePreviousEntrypoint(previousEntrypoint, installationRoot);
  chmodSync(join(previous.executableRoot, 'core', 'main.mjs'), 0o700);
  writeFileSync(join(previous.executableRoot, 'control-center', 'index.html'), '<main>Sapilume</main>', {
    mode: 0o600,
  });
  mkdirSync(previous.dataDir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    // Windows cleanup owners require the protected Sapilume DACL; plain
    // mkdir/chmod leaves the default inherited DACL on fixture trees.
    secureNativeFiles.ensureOwnerOnlyDirectory(join(installationRoot, 'generations'));
    secureNativeFiles.ensureOwnerOnlyDirectory(join(installationRoot, 'generations', 'executable'));
    secureNativeFiles.ensureOwnerOnlyDirectory(previous.executableRoot);
    secureNativeFiles.ensureOwnerOnlyDirectory(join(previous.executableRoot, 'core'));
    secureNativeFiles.ensureOwnerOnlyDirectory(join(previous.executableRoot, 'control-center'));
    secureNativeFiles.ensureOwnerOnlyDirectory(join(installationRoot, 'generations', 'data'));
    secureNativeFiles.ensureOwnerOnlyDirectory(previous.dataDir);
    secureNativeFiles.sealWindowsOwnerOnlyPath(join(previous.executableRoot, 'core', 'main.mjs'), false);
    secureNativeFiles.sealWindowsOwnerOnlyPath(join(previous.executableRoot, 'control-center', 'index.html'), false);
  }
  const liveDatabase = openDatabase(join(previous.dataDir, 'sapilume.db'), 5_000);
  let baton: InstallationLifecycleLockBaton | undefined;
  try {
    let initialMigrationsDir = defaultMigrationsDir;
    if (options.initialMigrationVersion !== undefined) {
      initialMigrationsDir = join(installationRoot, 'initial-migrations');
      mkdirSync(initialMigrationsDir, { mode: 0o700 });
      for (const name of readdirSync(defaultMigrationsDir)) {
        if (/^\d{4}_[a-z0-9_]+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= options.initialMigrationVersion) {
          copyFileSync(join(defaultMigrationsDir, name), join(initialMigrationsDir, name));
        }
      }
    }
    runMigrations(liveDatabase, initialMigrationsDir);
    const schemaVersion = liveDatabase.get<{ schema_version: number }>('SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1')?.schema_version;
    if (schemaVersion === undefined) throw new Error('package fixture schema is missing');
    liveDatabase.run(
      `INSERT INTO app_installations
      (installation_id, control_center_port, created_at_ms, data_generation_id, active_pair_binding_id)
      VALUES (?, ?, ?, ?, ?)`,
      payload.launcherControl.installationId,
      payload.launcherControl.controlCenterPort,
      1,
      previous.dataGenerationId,
      previous.activePairBindingId,
    );
    chmodSync(join(previous.dataDir, 'sapilume.db'), 0o600);
    if (process.platform === 'win32') {
      for (const entry of readdirSync(previous.dataDir)) {
        const entryPath = join(previous.dataDir, entry);
        if (lstatSync(entryPath).isFile()) secureNativeFiles.sealWindowsOwnerOnlyPath(entryPath, false);
      }
    }
    const previousFiles = walkArtifactFilesV1({
      root: previous.executableRoot,
      invalid,
      executablePaths: developmentExecutablePaths(),
    });
    const previousContract = developmentExecutableContract({ platform, arch, files: previousFiles });
    const previousEntrypointDigest = previousFiles.find(({ path }) => path === previous.entrypointRelative)?.sha256;
    if (previousEntrypointDigest === undefined) throw new Error('previous entrypoint is absent');
    payload = {
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        installationState: {
          mode: 'ACTIVE',
          retainedDataGeneration: null,
          activePair: {
            ...previous,
            schemaVersion,
            executableRootIdentity: rootIdentityV1(previous.executableRoot, invalid, platform),
            dataDirIdentity: rootIdentityV1(previous.dataDir, invalid, platform),
            platform,
            arch,
            entrypointDigest: previousEntrypointDigest,
            buildIdentity: previousContract.buildIdentity,
            executableInventoryDigest: previousContract.executableInventoryDigest,
          },
        },
        stableRuntime: { ...payload.launcherControl.stableRuntime, platform, arch },
        stableLauncher: { ...payload.launcherControl.stableLauncher, digest: previousLauncherDigest },
      },
      coordinatorPayload: {
        ...payload.coordinatorPayload,
        serviceRef: {
          serviceKind: platform === 'win32' ? 'windows-task' : 'macos-launch-agent',
          serviceId: 'com.sapilume.package-upgrade-test',
          definitionPath: join(controlRoot, 'package-service'),
          definitionDigest: createHash('sha256').update(Buffer.from('stable-package-service', 'utf8')).digest('hex'),
        },
      },
    };
    const store = new InstallationLifecycleStore(join(controlRoot, 'installation-lifecycle.json'));
    baton = acquireInstallationLifecycleLock(controlRoot, 'INSTALLER', nativeLockDurability);
    store.create(payload, baton);
    const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
    const candidateFiles = options.packageFiles ?? readSapkgTestFiles(join(repoRoot, 'apps', 'core', 'dist', 'development-executable'));
    const files =
      options.candidateMigrationPlan === undefined
        ? candidateFiles
        : candidateFiles.map((file) =>
            file.path === 'candidate/migration-plan.scj1' ? { ...file, content: Buffer.from(canonicalJsonScj1(options.candidateMigrationPlan)) } : file,
          );
    const contract = developmentExecutableContract({
      platform,
      arch,
      files: files.map(({ path, content, modeClass }) => ({
        path,
        bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        modeClass,
      })),
    });
    const packageRoot = join(installationRoot, 'package-input');
    mkdirSync(packageRoot, { mode: 0o700 });
    const migrationPlan = options.candidateMigrationPlan ?? {
      schema: 'SAPKG_MIGRATION_PLAN_V1' as const,
      family: 'sapilume-global-v1',
      inputMin: schemaVersion,
      inputMax: schemaVersion,
      output: schemaVersion,
      steps: [],
    };
    const built = writeSapkgTestPackage({
      root: packageRoot,
      files,
      manifest: {
        platform,
        arch,
        buildIdentity: contract.buildIdentity,
        uiRootRelative: 'control-center',
        databaseSchema: { family: migrationPlan.family, inputMin: migrationPlan.inputMin, inputMax: migrationPlan.inputMax, output: migrationPlan.output },
        migrationPlan,
        buildSequence: 1,
        policyEpoch: 1,
      },
    });
    const isolatedTempRoot = join(installationRoot, 'candidate-temp');
    mkdirSync(isolatedTempRoot, { mode: 0o700 });
    const input = {
      store,
      baton,
      packagePath: built.packagePath,
      exactPolicyBytes: built.exactPolicyBytes,
      operationsRoot: join(controlRoot, 'operations'),
      executableGenerationsRoot: join(installationRoot, 'generations', 'executable'),
      dataGenerationsRoot: join(installationRoot, 'generations', 'data'),
      backupRoot: join(installationRoot, 'managed', 'backups'),
      backupKey: randomBytes(32),
      liveDatabase,
      stableRuntimeNodePath: join(
        repoRoot,
        '.sapilume-toolchains',
        `node-v24.19.0-pnpm-10.30.3-${platform}-${arch}`,
        'runtime',
        platform === 'win32' ? 'node.exe' : 'bin/node',
      ),
      isolatedTempRoot,
    };
    return Object.freeze({
      installationRoot,
      store,
      baton,
      liveDatabase,
      previousPairId: previous.pairId,
      previousExecutableGenerationId: previous.executableGenerationId,
      previousDataGenerationId: previous.dataGenerationId,
      previousExecutableRoot: previous.executableRoot,
      previousDataDir: previous.dataDir,
      previousPair: payload.launcherControl.installationState.mode === 'ACTIVE' ? payload.launcherControl.installationState.activePair : previous,
      packageRoot,
      packageFiles: files,
      builtPackage: built,
      input,
    });
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    cleanupAndRethrow(error, 'package upgrade fixture initialization and cleanup failed', [() => baton?.release(), () => liveDatabase.close()]);
  }
}
