import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { readSapkgTestFiles, type SapkgTestFile } from '../test-support/sapkg-test-package.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { attestStableCoreActivation } from './lifecycle-activation.js';
import type { SapkgManifestV1 } from './package-format.js';
import { defaultMigrationsDir } from './paths.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';

function version36To42Package(): { readonly files: readonly SapkgTestFile[]; readonly plan: SapkgManifestV1['migrationPlan'] } {
  const repositoryRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
  const baseFiles = readSapkgTestFiles(join(repositoryRoot, 'apps', 'core', 'dist', 'development-executable'));
  const scripts = readdirSync(defaultMigrationsDir)
    .filter((name) => /^00(?:3[7-9]|4[0-2])_[a-z0-9_]+\.sql$/u.test(name))
    .sort();
  expect(scripts).toHaveLength(6);
  const migrationFiles: SapkgTestFile[] = [];
  const steps = scripts.map((name, index) => {
    const version = index + 37;
    expect(Number(name.slice(0, 4))).toBe(version);
    const sql = readFileSync(join(defaultMigrationsDir, name), 'utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    const sourceDigest = createHash('sha256').update(Buffer.from(sql, 'utf8')).digest('hex');
    const content = Buffer.from(
      `${sql}\nINSERT INTO sl_schema_migrations (version, name, sha256, applied_at_ms) VALUES (${version}, '${name}', '${sourceDigest}', 1);\n`,
    );
    const scriptRelative = `candidate/migrations/${name}`;
    migrationFiles.push({ path: scriptRelative, content, modeClass: 'REGULAR_0644' });
    return {
      stepId: `p4-${version}`,
      fromSchema: version - 1,
      toSchema: version,
      scriptRelative,
      scriptSha256: createHash('sha256').update(content).digest('hex'),
    };
  });
  const plan = {
    schema: 'SAPKG_MIGRATION_PLAN_V1' as const,
    family: 'sapilume-global-v1',
    inputMin: 36,
    inputMax: 41,
    output: 42,
    steps,
  };
  const files = baseFiles.filter(({ path }) => path !== 'candidate/migration-plan.scj1');
  files.push({ path: 'candidate/migration-plan.scj1', content: Buffer.from(canonicalJsonScj1(plan)), modeClass: 'REGULAR_0644' });
  files.push(...migrationFiles);
  return { files, plan };
}

it.skipIf(process.platform !== 'win32')(
  'upgrades 0036 to test-signed 0042 and rolls a failed launch back to 0036',
  async () => {
    const cleanupRoots: string[] = [];
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-p4-win-upgrade-'), cleanupRoots);
    let scenario: ReturnType<typeof createPackageUpgradeScenario> | undefined;
    let migratedDatabase: ReturnType<typeof openDatabase> | undefined;
    try {
      const packageInput = version36To42Package();
      scenario = createPackageUpgradeScenario(root, {
        initialMigrationVersion: 36,
        packageFiles: packageInput.files,
        candidateMigrationPlan: packageInput.plan,
      });
      expect(scenario.previousPair.schemaVersion).toBe(36);
      const prepared = await runIsolatedPackageUpgrade({
        ...scenario.input,
        isolationRoot: scenario.installationRoot,
        isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
      });
      expect(prepared.targetPair.schemaVersion).toBe(42);
      migratedDatabase = openDatabase(join(prepared.targetPair.dataDir, 'sapilume.db'), 5_000);
      expect(migratedDatabase.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 42 });
      expect(migratedDatabase.get('SELECT COUNT(*) AS total FROM sl_schema_migrations')).toEqual({ total: 42 });
      expect(migratedDatabase.all('PRAGMA foreign_key_check')).toEqual([]);
      expect(scenario.store.readV3()!.coordinatorPayload.currentOperation).toMatchObject({ kind: 'PACKAGE_UPGRADE' });
      migratedDatabase.close();
      migratedDatabase = undefined;
      scenario.liveDatabase.close();

      let stable = readStableLauncherStoreFile(scenario.store.path);
      for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET'] as const) {
        stable = writeStableLauncherStoreFile(
          scenario.store.path,
          stable.launcherControl.storeRevision,
          applyStableLauncherTransition({ control: stable.launcherControl, transition, nowMs: Date.now() }),
          scenario.baton,
        );
      }
      stable = writeStableLauncherStoreFile(
        scenario.store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({ control: stable.launcherControl, transition: 'WRITE_TARGET_INTENT', nowMs: Date.now(), attemptId: randomUUID() }),
        scenario.baton,
      );
      for (const transition of ['HANDLE_TARGET_HARD_CRASH', 'SWITCH_TO_PREVIOUS'] as const) {
        stable = writeStableLauncherStoreFile(
          scenario.store.path,
          stable.launcherControl.storeRevision,
          applyStableLauncherTransition({ control: stable.launcherControl, transition, nowMs: Date.now() }),
          scenario.baton,
        );
      }
      const rollbackAttemptId = randomUUID();
      stable = writeStableLauncherStoreFile(
        scenario.store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: stable.launcherControl,
          transition: 'WRITE_PREVIOUS_INTENT',
          nowMs: Date.now(),
          attemptId: rollbackAttemptId,
        }),
        scenario.baton,
      );
      const serviceRef = scenario.store.readV3()!.coordinatorPayload.serviceRef;
      if (serviceRef === null) throw new Error('package upgrade service binding missing');
      const service: CoreServiceController = {
        serviceKind: serviceRef.serviceKind,
        serviceId: serviceRef.serviceId,
        definitionPath: serviceRef.definitionPath,
        renderDefinition: () => 'stable-package-service',
        readInstalledDefinition: () => 'stable-package-service',
        install: async () => {},
        kickstart: async () => {},
        unload: async () => {},
        removeDefinition: () => {},
        uninstall: async () => {},
        isLoaded: async () => true,
        loadedPid: async () => null,
        ownsRuntime: async () => true,
        uninstallRecoveryAction: () => 'none',
      };
      const serviceDescriptor: CoreServiceDescriptor = { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' };
      await attestStableCoreActivation({
        storePath: scenario.store.path,
        generationsRoot: join(root, 'generations'),
        backupRoot: scenario.input.backupRoot,
        baton: scenario.baton,
        pair: scenario.previousPair,
        launchAttemptToken: rollbackAttemptId,
        uiRoot: join(scenario.previousPair.executableRoot, scenario.previousPair.uiRootRelative),
        nowMs: Date.now(),
        service,
        serviceDescriptor,
      });
      const rolledBack = scenario.store.readV3()!;
      expect(rolledBack.launcherControl).toMatchObject({
        applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_UPGRADE_ROLLED_BACK' },
        installationState: { mode: 'ACTIVE', activePair: { pairId: scenario.previousPairId, schemaVersion: 36 } },
        operationControl: null,
      });
      expect(rolledBack.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
        kind: 'PACKAGE_UPGRADE',
        outcome: 'ROLLED_BACK',
        summaryCode: 'PACKAGE_UPGRADE_TARGET_CRASH_ROLLBACK',
      });
      migratedDatabase = openDatabase(join(scenario.previousPair.dataDir, 'sapilume.db'), 5_000);
      expect(migratedDatabase.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 36 });
    } finally {
      migratedDatabase?.close();
      if (scenario?.liveDatabase.isOpen) scenario.liveDatabase.close();
      if (scenario?.baton.isHeld()) scenario.baton.release();
      for (const path of cleanupRoots) rmSync(path, { recursive: true, force: true });
    }
  },
  120_000,
);
