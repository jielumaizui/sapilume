import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');

/** relative() uses the host separator; expectations are POSIX-anchored. Identity on POSIX hosts. */
const toPosixPath = (path: string): string => path.split(sep).join('/');

function productionFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return (entry.name.endsWith('.ts') || entry.name.endsWith('.cc')) && !/\.(?:test|integration)\.ts$/u.test(entry.name) ? [path] : [];
  });
}

const platformSources = [...productionFiles(join(repositoryRoot, 'apps')), ...productionFiles(join(repositoryRoot, 'packages'))];
const platformSourceText = new Map(platformSources.map((path) => [path, readFileSync(path, 'utf8')]));
const sourceText = (path: string): string => platformSourceText.get(path)!;

describe('P2-06 platform-service ownership boundary', () => {
  it('runs every platform reliability gate through one published Node toolchain owner', () => {
    const rootPackage = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const gate = readFileSync(join(repositoryRoot, 'scripts/p2-lifecycle-gate.mjs'), 'utf8');
    const portableGate = readFileSync(join(repositoryRoot, 'scripts/p2-portable-gate.mjs'), 'utf8');
    const restoreGate = readFileSync(join(repositoryRoot, 'scripts/p2-restore-gate.mjs'), 'utf8');
    const runtime = readFileSync(join(repositoryRoot, 'scripts/p2-gate-runtime.mjs'), 'utf8');

    expect(rootPackage.scripts?.['test:p2-lifecycle']).toBe('node scripts/p2-lifecycle-gate.mjs test');
    expect(rootPackage.scripts?.['test:performance:p2-lifecycle']).toBe('node scripts/p2-lifecycle-gate.mjs performance');
    expect(rootPackage.scripts?.['test:p2-restore']).toBe('node scripts/p2-restore-gate.mjs test');
    expect(rootPackage.scripts?.['test:performance:p2-restore']).toBe('node scripts/p2-restore-gate.mjs performance');
    expect(rootPackage.scripts?.['test:performance']?.split(' && ')).toContain('pnpm test:performance:p2-platform-reliability');
    const platformPerformance = readFileSync(new URL('../../../../scripts/p2-platform-reliability-gate.mjs', import.meta.url), 'utf8');
    expect(platformPerformance).toContain("'p2-lifecycle-gate.mjs'");
    expect(platformPerformance).toContain("'p2-restore-gate.mjs'");
    for (const owner of [gate, portableGate, restoreGate]) {
      expect(owner).toContain('createP2GateRuntime({');
    }
    expect(runtime).toContain('requirePublishedNodeRuntime()');
    expect(runtime).toContain("join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs')");
    expect(runtime).toContain('spawnSync(nodeExecutable, argumentsList');
  });

  it('routes production startup and every bridge through the lifecycle control root', () => {
    const main = readFileSync(join(repositoryRoot, 'apps/core/src/main.ts'), 'utf8');
    const bridge = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'), 'utf8');
    const credentials = readFileSync(join(repositoryRoot, 'packages/contracts/src/credential-account.ts'), 'utf8');
    const effects = readFileSync(join(repositoryRoot, 'apps/core/src/composition/production-lifecycle-external-effects.ts'), 'utf8');
    const offlineRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/offline-restore.ts'), 'utf8');
    const databaseSwitchPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/database-switch-platform-policy.ts'), 'utf8');
    const codexMcp = readFileSync(join(repositoryRoot, 'apps/codex-connector/src/mcp-main.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');

    expect(main).toContain("const commands = ['open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset']");
    expect(main).toContain("openControlCenter({ runtimeRoot: join(layout.controlRoot, 'runtime') }");
    expect(bridge).toContain("'Sapilume', 'control', 'runtime'");
    expect(bridge).toContain('readConnectorRuntimeDescriptor');
    expect(effects).toContain("join(input.layout.controlRoot, 'runtime')");
    expect(effects).not.toContain('context.pair.dataDir');
    expect(credentials).not.toMatch(/export function (?:bootstrap|agentBinding)CredentialAccount/u);
    expect(codexMcp).toContain('installationAgentBindingCredentialAccountV2');
    expect(codexMcp).toContain('readConnectorRuntimeDescriptor(dataDir).installationId');
    expect(offlineRestore).toContain('acquireInstallationLifecycleLock');
    expect(offlineRestore).not.toContain('acquireCoreInstanceLock');
    expect(offlineRestore).not.toContain('process.platform');
    expect(offlineRestore).toContain('databaseSwitchPlatformPolicyFor(input.platform.kind)');
    expect(databaseSwitchPolicy).toContain(
      "return platformKind === 'windows' || platformKind === 'win32' ? windowsDatabaseSwitchPlatformPolicy : baselineDatabaseSwitchPlatformPolicy;",
    );
    expect(root).not.toContain('updateControlCenterPort');
  });

  it('keeps performance startup on the canonical composition root instead of the public CLI entrypoint', () => {
    const main = readFileSync(join(repositoryRoot, 'apps/core/src/main.ts'), 'utf8');
    const performanceCore = readFileSync(join(repositoryRoot, 'apps/core/performance/source-core-process.mjs'), 'utf8');
    const hiveFixture = readFileSync(join(repositoryRoot, 'apps/core/performance/hive-performance-fixture.ts'), 'utf8');

    expect(main).not.toMatch(/export\s+(?:\*|\{[^}]*\bstartCore\b[^}]*\})\s+from\s+['"]\.\/composition\/root\.js['"]/u);
    expect(performanceCore).toContain("import { startCore } from '../dist/composition/root.js'");
    expect(performanceCore).toContain("coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform)");
    expect(performanceCore).toContain('startCore({ dataDir, port, platform, runtimePlatformPolicy, autoOpen: false');
    expect(performanceCore).not.toContain('dist/development-executable/core/main.mjs');
    const digestBeforeQuality = new RegExp(
      [
        String.raw`const ownerDigest = await canonicalHiveOwnerDigest\(database\);`,
        String.raw`if \(qualityState === 'CURRENT'\) await convergeQualityOwner\(database\);`,
        String.raw`return ownerDigest;`,
      ].join(String.raw`\s*`),
      'u',
    );
    expect(hiveFixture).toMatch(digestBeforeQuality);
  });

  it('runs installed E2E cores through the host runtime policy while retaining test-owned services', () => {
    const commandWorker = readFileSync(join(repositoryRoot, 'tests/e2e/command-worker.mjs'), 'utf8');
    const portableRestore = readFileSync(join(repositoryRoot, 'tests/e2e/p2-portable-restore.spec.ts'), 'utf8');
    const selector = "coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform)";

    expect(commandWorker).toContain("kind = 'e2e-process'");
    expect(commandWorker).toContain(selector);
    expect(commandWorker).toContain('runtimePlatformPolicy: E2E_RUNTIME_PLATFORM_POLICY,');
    expect(portableRestore).toContain(selector);
    expect(portableRestore.match(/runtimePlatformPolicy: E2E_RUNTIME_PLATFORM_POLICY,/gu)).toHaveLength(2);
  });

  it('keeps the generic restore fixture baseline while the Windows performance denominator injects both Windows owners', () => {
    const fixture = readFileSync(join(repositoryRoot, 'apps/core/src/test-support/portable-restore-fixture.ts'), 'utf8');
    const genericRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-restore.test.ts'), 'utf8');
    const windowsPerformance = readFileSync(join(repositoryRoot, 'apps/core/performance/p2-portable-restore.test.ts'), 'utf8');

    expect(fixture).toContain('readonly cryptoPolicy?: PortableArchiveCryptoPolicy;');
    expect(fixture).toContain('cryptoPolicy: options.cryptoPolicy');
    expect(genericRestore).not.toContain('windowsPortableArchiveCryptoPolicy');
    expect(genericRestore).not.toContain('windowsReadModelPublication');
    expect(windowsPerformance).toContain('cryptoPolicy: windowsPortableArchiveCryptoPolicy');
    expect(windowsPerformance).toContain('readModelPublication: windowsReadModelPublication');
    expect(windowsPerformance).toContain("const SAMPLES = process.platform === 'win32' ? 20 : 5;");
  });

  it('keeps macOS launchctl and the default service location in one shared native owner', () => {
    const launchctlOwners = platformSources
      .filter((path) => /execFile\(\s*['"]launchctl['"]/u.test(sourceText(path)))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();
    const locationOwners = platformSources
      .filter((path) => /Library', 'LaunchAgents'/u.test(sourceText(path)))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();

    expect(launchctlOwners).toEqual(['packages/agent-connector-bridge/src/macos-core-service.ts']);
    expect(locationOwners).toEqual(['packages/agent-connector-bridge/src/macos-core-service.ts']);
    expect(existsSync(join(repositoryRoot, 'apps/core/src/platform/macos-launcher.ts'))).toBe(false);
  });

  it('keeps macOS credentials in one shared Security.framework owner', () => {
    const corePlatform = readFileSync(join(repositoryRoot, 'apps/core/src/platform/macos-platform.ts'), 'utf8');
    const bridgeClient = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'), 'utf8');
    const keychainPort = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/macos-keychain.ts'), 'utf8');
    const nativeOwner = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/native/secure_files_macos_credentials.cc'), 'utf8');
    const binding = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/binding.gyp'), 'utf8');

    expect(corePlatform).toContain("from '@sapilume/agent-connector-bridge/macos-keychain'");
    expect(bridgeClient).toContain("from './macos-keychain.js'");
    expect(keychainPort).toContain('createMacosCredential(service, account, secret');
    expect(nativeOwner).toContain('SecKeychainItemCreateFromContent(');
    expect(nativeOwner).toContain('SecAccessCreate(');
    expect(nativeOwner).toContain('SecKeychainFindGenericPassword(');
    expect(nativeOwner).toContain('SecKeychainItemDelete(');
    expect(nativeOwner).toContain('SecKeychainSetUserInteractionAllowed(false)');
    expect(nativeOwner).toContain('MACOS_KEYCHAIN_ACCESS_REPAIR_REQUIRES_TRUSTED_CALLER');
    expect(nativeOwner).not.toContain('SecKeychainItemSetAccess(');
    const deleteOwner = nativeOwner.slice(
      nativeOwner.indexOf('napi_value macos_delete_credential'),
      nativeOwner.indexOf('\n}\n\n} // namespace', nativeOwner.indexOf('napi_value macos_delete_credential')),
    );
    expect(deleteOwner).toContain('find_item(');
    expect(deleteOwner).not.toContain('PasswordContent');
    expect(deleteOwner).not.toContain('find_password(');
    expect(deleteOwner).toContain('credential lookup after delete');
    expect(binding).toContain('"-framework Security"');
    expect(`${corePlatform}\n${bridgeClient}`).not.toMatch(/\/usr\/bin\/security|add-generic-password|ADD_GENERIC_PASSWORD_EXPECT_SCRIPT/u);
  });

  it('keeps generic composition and bridge clients on the explicit service port', () => {
    const main = readFileSync(join(repositoryRoot, 'apps/core/src/main.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');
    const client = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'), 'utf8');

    expect(main).toContain('requireInstallLifecyclePlatform');
    expect(main).not.toMatch(/MacosPlatformAdapter|MacosCoreLauncher|ProcessLaunchctlRunner/u);
    expect(root).toContain('createDefaultPlatformAdapter');
    expect(root).not.toContain('MacosPlatformAdapter');
    expect(client).toContain("from './macos-core-service.js';");
    expect(client).not.toMatch(/runLaunchctl|kickstartViaLaunchAgent|defaultLaunchAgentPlistPath/u);
  });

  it('keeps Windows credentials and Task Scheduler inside the shared native owner', () => {
    const bridgeClient = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'), 'utf8');
    const windowsPlatform = readFileSync(join(repositoryRoot, 'apps/core/src/platform/windows-platform.ts'), 'utf8');
    const windowsService = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/windows-core-service.ts'), 'utf8');
    const lifecycle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/production-installation-lifecycle.ts'), 'utf8');
    const retainedUninstall = readFileSync(join(repositoryRoot, 'apps/core/src/composition/installation-lifecycle-retained-uninstall.ts'), 'utf8');
    const windowsNative = productionFiles(join(repositoryRoot, 'packages/agent-connector-bridge/native')).map(sourceText).join('\n');
    const windowsTaskContract = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/native/secure_files_windows_task_internal.h'), 'utf8');
    const windowsNativeBoundaryFiles = platformSources
      .filter((path) => /Cred(Read|Write|Delete)W|ITaskService|taskschd\.h/u.test(sourceText(path)))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();

    expect(bridgeClient).not.toContain('powershell.exe');
    expect(bridgeClient).not.toContain('WINDOWS_CREDENTIAL_READ_SCRIPT');
    expect(windowsPlatform).not.toMatch(/powershell|schtasks|cmd\.exe/iu);
    expect(windowsService).not.toContain('schtasks');
    expect(windowsService).toContain("createHash('sha256')");
    expect(windowsNativeBoundaryFiles).toEqual([
      'packages/agent-connector-bridge/native/secure_files_windows_credentials.cc',
      'packages/agent-connector-bridge/native/secure_files_windows_desktop.cc',
      'packages/agent-connector-bridge/native/secure_files_windows_task_commands.cc',
    ]);
    expect(bridgeClient).toContain('withWindowsCoreStart');
    expect(bridgeClient).not.toMatch(/process\.platform === 'win32'\s*\?\s*operation\(\)/u);
    expect(windowsService).toContain('runtime.pid === taskEnginePid');
    expect(lifecycle).toContain('platform.createCoreLauncher(layout)');
    expect(retainedUninstall).toContain('readInstalledDefinition()');
    expect(retainedUninstall).toContain('loadedPid()');
    expect(windowsService).toContain('replaceWindowsCoreTaskIfExact');
    expect(windowsService).toContain('await this.restartTask(task)');
    expect(windowsNative).toContain('TASK_CREATE : TASK_CREATE_OR_UPDATE');
    expect(windowsTaskContract).toContain('Sapilume.CoreTask.Mutation');
    expect(windowsTaskContract).toContain('Sapilume.CredentialManager.Mutation');
    expect(windowsNative.match(/Sapilume\.CredentialManager\.Mutation/gu)).toBeNull();
    expect(windowsNative).toContain('put_MultipleInstances(TASK_INSTANCES_IGNORE_NEW)');
    expect(windowsNative).toContain('put_ExecutionTimeLimit(execution_time_limit.get())');
    expect(windowsNative).toContain('trigger.get()->put_ExecutionTimeLimit(trigger_time_limit.get())');
    expect(windowsNative).toContain('put_DisallowStartIfOnBatteries(VARIANT_FALSE)');
    expect(windowsNative).toContain('put_StopIfGoingOnBatteries(VARIANT_FALSE)');
  });

  it('keeps the exact Windows owner-only DACL inside the shared native owner', () => {
    const filesystemDiscipline = readFileSync(join(repositoryRoot, 'apps/core/src/composition/fs-target-discipline.ts'), 'utf8');
    const portableScratchDiscipline = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-scratch-discipline.ts'), 'utf8');
    const bridgeSafeFiles = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/safe-files.ts'), 'utf8');
    const windowsNative = productionFiles(join(repositoryRoot, 'packages/agent-connector-bridge/native')).map(sourceText).join('\n');
    const daclOwners = platformSources
      .filter((path) => /DACL_SECURITY_INFORMATION|AddAccessAllowedAceEx\(/u.test(sourceText(path)))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();
    const integrityLabelOwners = platformSources
      .filter((path) => sourceText(path).includes('LABEL_SECURITY_INFORMATION'))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();

    expect(daclOwners).toEqual([
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    ]);
    expect(integrityLabelOwners).toEqual(['packages/agent-connector-bridge/native/secure_files_windows_office_sandbox.cc']);
    expect(bridgeSafeFiles).toContain('sealWindowsOwnerOnlyPath');
    expect(bridgeSafeFiles).toContain('assertWindowsOwnerOnlyPath');
    expect(filesystemDiscipline).toContain("from '@sapilume/agent-connector-bridge/secure-native-files'");
    expect(portableScratchDiscipline).toContain("from '@sapilume/agent-connector-bridge/secure-native-files'");
    expect(portableScratchDiscipline).toContain('ensureOwnerOnlyScratchDirectory');
    expect(portableScratchDiscipline).toContain('createOwnerOnlyScratchDirectory');
    expect(filesystemDiscipline).toContain('createOwnerOnlyScratchRegularFile');
    expect(filesystemDiscipline).toContain('describeOwnerOnlyScratchDirectory');
    expect(portableScratchDiscipline).toContain('stabilizeOwnerOnlyScratchRegularFile');
    expect(portableScratchDiscipline).toContain('ownerOnlyScratchDirectoryEntries');
    expect(portableScratchDiscipline).toContain('removeOwnerOnlyScratchDirectory');
    expect(filesystemDiscipline).not.toContain("from '@sapilume/agent-connector-bridge/safe-files'");
    expect(portableScratchDiscipline).not.toContain("from '@sapilume/agent-connector-bridge/safe-files'");
    expect(windowsNative).toContain('verify_windows_scratch_directory_dacl');
    expect(windowsNative).toContain('verify_windows_inherited_scratch_file_dacl');
    expect(windowsNative).toContain('seal_windows_scratch_directory_dacl');
    expect(windowsNative).toContain('GetTokenInformation(token.get(), InformationClass');
    expect(windowsNative).toContain('current_windows_token_sid<TOKEN_OWNER, TokenOwner>');
    expect(windowsNative).toContain('EqualSid(owner, default_owner.data())');
  });

  it('keeps the explicit non-Windows branches at their canonical owners', () => {
    const lifecycle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-stack-lifecycle.ts'), 'utf8');
    const database = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database.ts'), 'utf8');
    const windowsDatabase = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/windows-sqlite-database.ts'), 'utf8');
    const checkpointBurst = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-checkpoint-burst.ts'), 'utf8');
    const backupProcess = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-backup-process.ts'), 'utf8');
    const backupEntry = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-backup-entry.ts'), 'utf8');
    const childSupervisor = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-child-process-supervisor.ts'), 'utf8');
    const backupTarget = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/windows-sqlite-backup-target.ts'), 'utf8');
    const physicalFiles = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/windows-sqlite-physical-files.ts'), 'utf8');
    const databasePlatformPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/database-platform-policy.ts'), 'utf8');
    const checkpointEntry = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-checkpoint-entry.ts'), 'utf8');
    const durableRunner = readFileSync(join(repositoryRoot, 'apps/core/src/support/durable-work/durable-work-runner.ts'), 'utf8');
    const readModelStore = readFileSync(join(repositoryRoot, 'apps/core/src/support/read-models/read-model-store.ts'), 'utf8');
    const baselineReadModelMaintenance = readFileSync(join(repositoryRoot, 'apps/core/src/support/read-models/read-model-maintenance.ts'), 'utf8');
    const hiveReadModel = readFileSync(join(repositoryRoot, 'apps/core/src/support/read-models/cognition-hive-read-model.ts'), 'utf8');
    const sourceReadModel = readFileSync(join(repositoryRoot, 'apps/core/src/support/read-models/source-library-read-model.ts'), 'utf8');
    const readModelComposition = readFileSync(join(repositoryRoot, 'apps/core/src/composition/read-model-publication.ts'), 'utf8');
    const windowsReadModelPublication = readFileSync(join(repositoryRoot, 'apps/core/src/composition/windows-read-model-publication.ts'), 'utf8');
    const coreRuntimePlatformPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-runtime-platform-policy.ts'), 'utf8');
    const readModelStack = readFileSync(join(repositoryRoot, 'apps/core/src/composition/read-model-stack.ts'), 'utf8');
    const coreStack = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-stack.ts'), 'utf8');
    const commandRouter = readFileSync(join(repositoryRoot, 'apps/core/src/application/application-command-router.ts'), 'utf8');
    const officePool = readFileSync(join(repositoryRoot, 'apps/core/src/modules/source-evidence/office-worker-pool.ts'), 'utf8');
    const windowsOfficePool = readFileSync(join(repositoryRoot, 'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'), 'utf8');
    const portableFormat = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-format.ts'), 'utf8');
    const portableCryptoPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-crypto-policy.ts'), 'utf8');
    const portablePlatformPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-platform-policy.ts'), 'utf8');
    const portableExport = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-export.ts'), 'utf8');
    const portableRecovery = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-recovery.ts'), 'utf8');
    const portableOrigins = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-export-origins.ts'), 'utf8');
    const portableRoutes = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/loopback-http/portable-archive-routes.ts'), 'utf8');
    const stableLauncher = readFileSync(join(repositoryRoot, 'apps/core/src/composition/stable-launcher-main.ts'), 'utf8');
    const stableLauncherPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/stable-launcher-platform-policy.ts'), 'utf8');
    const stableLauncherStore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/stable-launcher-store.ts'), 'utf8');
    const activation = readFileSync(join(repositoryRoot, 'apps/core/src/composition/lifecycle-activation.ts'), 'utf8');
    const pragmaValue = database.slice(database.indexOf('  pragmaValue<T>('), database.indexOf('  /** Schema-rebuild migrations only'));
    const baselineWriterOpen = database.slice(database.indexOf('export function openDatabase('), database.indexOf('/** Context child-process connection'));
    const transientScratch = database.slice(database.indexOf('export function openTransientScratchDatabase('));

    expect(lifecycle).toContain('start(intervalMs, { initialPass: false })');
    expect(database).not.toMatch(/\b(?:Windows|windows|win32)\b/u);
    expect(database).not.toContain('enableAutomaticWriteAheadLogCheckpoints');
    expect(database).not.toContain('waitForWriteAheadLogCheckpoint');
    expect(database).not.toContain('drainWriteAheadLogCheckpoint');
    expect(pragmaValue).toContain('return this.driver.pragma(source, { simple: true }) as T;');
    expect(pragmaValue).not.toContain('this.driver.prepare');
    expect(transientScratch).toContain('initializeTransientScratchDatabaseDriver(driver, input)');
    expect(database).not.toContain('synchronous = OFF');
    expect(windowsDatabase).toContain('export class WindowsSqliteDatabase extends SqliteDatabase');
    expect(windowsDatabase).toContain('enableAutomaticWriteAheadLogCheckpoints(): void');
    expect(windowsDatabase).toContain('async waitForWriteAheadLogCheckpoint(): Promise<void>');
    expect(windowsDatabase).toContain('async drainWriteAheadLogCheckpoint(): Promise<void>');
    expect(windowsDatabase).toContain('initializeTransientScratchDatabaseDriver(driver, input)');
    expect(windowsDatabase).toContain("driver.pragma('synchronous = OFF')");
    expect(windowsDatabase).toContain("driver.pragma('temp_store = MEMORY')");
    expect(windowsDatabase).toContain("driver.pragma('temp_store', { simple: true }) !== 2");
    expect(baselineWriterOpen).not.toContain('temp_store');
    expect(windowsDatabase).toContain('backupPageBatch(pageSizeBytes, BACKUP_COPY_BATCH_BYTES)');
    expect(windowsDatabase).toContain('const burst = new WindowsCheckpointBurst(generation);');
    expect(windowsDatabase).toContain('prepareWindowsSqliteBackupTarget({');
    expect(windowsDatabase).toContain('closeRetiredWriteAheadLog(): WindowsClosedWriteAheadLogReceipt');
    expect(checkpointBurst).toContain('WINDOWS_CHECKPOINT_BURST_ATTEMPT_LIMIT = 2');
    expect(backupProcess).toContain('spawnWindowsDatabaseChild({');
    expect(backupProcess).toContain("owner: 'BACKUP'");
    expect(backupEntry).toContain('assertWindowsSqliteReservedBackupTarget(target)');
    expect(backupEntry.match(/assertWindowsSqliteBackupTargetIdentityUnchanged\(target\)/gu)).toHaveLength(2);
    expect(childSupervisor).toContain("const CHILD_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const;");
    expect(childSupervisor).toContain('detached: false');
    expect(backupTarget).toContain('destinationPaths.map((path) => () => {');
    expect(backupTarget).toContain('physicalFiles.length !== 1');
    expect(physicalFiles).toContain("WINDOWS_SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal']");
    expect(databasePlatformPolicy).toContain(
      "return platformKind === 'windows' || platformKind === 'win32' ? windowsDatabasePlatformPolicy : baselineDatabasePlatformPolicy;",
    );
    expect(databasePlatformPolicy).not.toContain('createDatabasePlatformPolicy');
    expect(databasePlatformPolicy).toContain('openDatabase: openBaselineDatabase');
    expect(databasePlatformPolicy).toContain('openDatabase: openWindowsDatabase');
    expect(checkpointEntry).toContain("database.pragma('journal_mode', { simple: true })");
    expect(checkpointEntry).toContain("database.pragma('synchronous = FULL')");
    expect(checkpointEntry).toContain("journalMode !== 'wal' || synchronous !== 2");
    expect(durableRunner).not.toContain('process.platform');
    expect(durableRunner).not.toContain('yieldAfterMaintenanceClaim');
    expect(readModelStore).toContain('claimDue(nowMs: number');
    expect(readModelStore).toContain('this.advanceAppliedWatermark(space);');
    expect(readModelStore).not.toMatch(/Windows|claimProjectionEpoch|completeProjectionQuantum/u);
    expect(hiveReadModel).not.toContain('process.platform');
    expect(hiveReadModel).toContain('baselineHiveCellWriteStrategy');
    expect(hiveReadModel).toContain('batchSize: 1_000');
    expect(hiveReadModel).toContain("encoding: 'json'");
    expect(hiveReadModel).toContain('INSERT INTO app_cognition_hive_cells');
    expect(hiveReadModel).toContain('FROM json_each(?) WHERE 1');
    expect(hiveReadModel).toContain('this.db.run(');
    expect(hiveReadModel).not.toMatch(/hiveCellWriter|HiveCellProjectionWriter/u);
    expect(sourceReadModel).not.toContain('process.platform');
    expect(sourceReadModel).toContain("sql: 'SELECT CAST(value AS TEXT) FROM json_each(?)'");
    expect(sourceReadModel).toContain('this.selection.cte(ids, payload)');
    expect(readModelComposition).toContain('baselineReadModelPublication');
    expect(readModelComposition).toContain('readonly receiptBatchLimits: ReadModelReceiptBatchLimits');
    expect(readModelComposition).not.toMatch(/createStore|createMaintenance/u);
    expect(readModelComposition).not.toContain('process.platform');
    expect(readModelComposition).not.toContain('windows-read-model-publication');
    expect(coreRuntimePlatformPolicy).toContain('readModelPublication: baselineReadModelPublication');
    expect(coreRuntimePlatformPolicy).toContain('readModelPublication: windowsReadModelPublication');
    expect(windowsReadModelPublication).toContain('sources: 192');
    expect(windowsReadModelPublication).toContain('batchSize: 1_500');
    expect(windowsReadModelPublication).toContain("encoding: 'values'");
    expect(windowsReadModelPublication).toContain('hive: 2_000');
    expect(windowsReadModelPublication).not.toMatch(/INSERT INTO|app_cognition_hive_cells|db\.run|runMany/u);
    expect(windowsReadModelPublication).not.toMatch(/Store|Maintenance|Epoch|Continuation/u);
    expect(baselineReadModelMaintenance).toContain('this.dependencies.hive.applyCognitions(cognitionIds, nowMs)');
    expect(readModelStack).toContain('input.publication.sourceSelection');
    expect(readModelStack).toContain('new CognitionHiveReadModel(input.database, input.publication.hiveCellWrite)');
    expect(readModelStack).toContain('maintenance: new ReadModelMaintenance({');
    expect(readModelStack).toContain('receiptBatchLimits: input.publication.receiptBatchLimits');
    expect(coreStack).toContain('const readModelPublication = deps.readModelPublication;');
    expect(coreStack).toContain('const readModelStore = new ReadModelStore(database);');
    expect(coreStack).not.toContain('process.platform');
    expect(commandRouter).not.toContain('process.platform');
    expect(commandRouter).toContain('this.dependencies.foregroundPublisher.markNotificationDelivered(view.commandId)');
    expect(officePool).not.toContain('process.platform');
    expect(officePool).toContain('child = fork(this.entryPath, [], {');
    expect(windowsOfficePool).toContain('windowsOfficeWorkerLaunch');
    expect(windowsOfficePool).toContain('WindowsOfficeArtifactRecord');
    expect(portableFormat).not.toContain('process.platform');
    expect(portableFormat).toContain('if (Buffer.isBuffer(key)) key.fill(0)');
    expect(portableOrigins).not.toContain('process.platform');
    expect(portableRoutes).not.toContain('process.platform');
    expect(portableExport).not.toContain('process.platform');
    expect(portableRecovery).not.toContain('process.platform');
    expect(portablePlatformPolicy).toContain('readonly deferActiveScratchSweep: boolean;');
    expect(portablePlatformPolicy).toContain('producer: producer(platform, arch)');
    expect(portableRecovery).toContain('this.dependencies.deferActiveScratchSweep === true');
    expect(portableOrigins).toContain('.protectBorrowedKey(input.originAliasKey)');
    expect(portableCryptoPolicy).toContain("return platform === 'win32' ? windowsPortableArchiveCryptoPolicy : baselinePortableArchiveCryptoPolicy");
    expect(portableCryptoPolicy).toContain('protectBorrowedKey: (key) => createSecretKey(key)');
    expect(stableLauncher).not.toContain('process.platform');
    expect(stableLauncher).toContain('policy.preparedTransition(control)');
    expect(stableLauncher).toContain('policy.releaseBatonAfterLaunch(failed)');
    expect(stableLauncherPolicy).toContain("control.operationControl?.kindToken === 'PORTABLE_RESTORE_ACTIVATION'");
    expect(stableLauncherPolicy).toContain("'ACTIVATE_PREPARED_TARGET_WINDOWS'");
    expect(stableLauncherPolicy).toContain("'ADVANCE_PREPARED'");
    expect(stableLauncherStore).not.toContain('process.platform');
    expect(stableLauncherStore).toContain("case 'ACTIVATE_PREPARED_TARGET_WINDOWS':");
    expect(activation).not.toContain('process.platform');
    expect(activation).toContain('stableLauncherPlatformPolicyForService(input.service.serviceKind)');
  });

  it('routes every production SQLite opener through the sole platform policy', () => {
    const writerOwners = [
      'backup-restore.ts',
      'data-generation-materializer.ts',
      'installation-lifecycle-baseline.ts',
      'installation-lifecycle-coordinator.ts',
      'installation-lifecycle-repair.ts',
      'installation-lifecycle-retained-uninstall.ts',
      'legacy-data-generation-materializer.ts',
      'legacy-database-transient-settlement.ts',
      'offline-restore.ts',
      'portable-archive-restore.ts',
    ];
    const readonlyOwners = [
      'composition/installation-reset.ts',
      'composition/portable-archive-export.ts',
      'composition/portable-staging-attestation.ts',
      'modules/context/worker/context-worker-entry.ts',
    ];
    const performanceOwners = [
      'hive-performance-fixture.ts',
      'source-performance-fixture.ts',
      'web-performance-fixture.ts',
      'backup-large-fixture-process.mjs',
      'backup-large-run-process.mjs',
    ];

    for (const owner of writerOwners) {
      const source = readFileSync(join(repositoryRoot, 'apps/core/src/composition', owner), 'utf8');
      expect(source).toContain("from './database-platform-policy.js'");
    }
    for (const owner of readonlyOwners) {
      const source = readFileSync(join(repositoryRoot, 'apps/core/src', owner), 'utf8');
      expect(source).toContain('database-platform-policy.js');
    }
    for (const owner of performanceOwners) {
      const source = readFileSync(join(repositoryRoot, 'apps/core/performance', owner), 'utf8');
      expect(source).toContain('composition/database-platform-policy.js');
    }

    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');
    const runtimePolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-runtime-platform-policy.ts'), 'utf8');
    expect(root).toContain('const databasePlatformPolicy = runtimePlatformPolicy.database;');
    expect(root).toContain('databasePlatformPolicy.openDatabase(dbPath, config.sqliteBusyTimeoutMs.value)');
    expect(root).not.toContain("from './database-platform-policy.js'");
    expect(runtimePolicy).toContain('readonly database: DatabasePlatformPolicy;');
    expect(runtimePolicy).toContain('database: baselineDatabasePlatformPolicy');
    expect(runtimePolicy).toContain('database: windowsDatabasePlatformPolicy');

    const transientOwner = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/portable-archive-relationship-index.ts'), 'utf8');
    const baselineRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/online-backup-restore.ts'), 'utf8');
    const windowsRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/windows-online-backup-restore.ts'), 'utf8');
    expect(transientOwner).toContain("from '../../composition/database-platform-policy.js'");
    expect(baselineRestore).toContain("from '../adapters/sqlite/database.js'");
    expect(baselineRestore).not.toMatch(/\b(?:Windows|windows|win32)\b/u);
    expect(windowsRestore).toContain("from '../adapters/sqlite/windows-sqlite-database.js'");
    expect(windowsRestore).not.toContain('openDatabase, type SqliteDatabase');
  });

  it('keeps the Windows checkpoint child policy at its canonical owner', () => {
    const database = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database.ts'), 'utf8');
    const checkpointEntry = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-checkpoint-entry.ts'), 'utf8');

    expect(database).not.toMatch(/\b(?:Windows|windows|win32)\b/u);
    expect(database).not.toContain('enableAutomaticWriteAheadLogCheckpoints');
    expect(checkpointEntry).toContain("database.pragma('journal_mode', { simple: true })");
    expect(checkpointEntry).toContain("database.pragma('synchronous = FULL')");
    expect(checkpointEntry).toContain("journalMode !== 'wal' || synchronous !== 2");
  });

  it('keeps production portable snapshots on an explicitly injected host policy', () => {
    const portableStackPath = join(repositoryRoot, 'apps/core/src/composition/portable-archive-stack.ts');
    const portableStack = readFileSync(portableStackPath, 'utf8');
    const portableCoordinator = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-export.ts'), 'utf8');
    const portableWriter = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-writer.ts'), 'utf8');
    const productionConstructors = platformSources
      .filter((path) => sourceText(path).includes('new PortableArchiveExportCoordinator({'))
      .map((path) => toPosixPath(relative(repositoryRoot, path)));

    expect(productionConstructors).toEqual(['apps/core/src/composition/portable-archive-stack.ts']);
    expect(portableStack).toContain('readonly platformPolicy: PortableArchivePlatformPolicy;');
    expect(portableStack).toContain('platformPolicy: input.platformPolicy,');
    expect(portableStack).not.toContain('createPortableArchivePlatformPolicy');
    expect(portableWriter).not.toContain('createPortableArchivePlatformPolicy');
    expect(portableWriter).toContain('readonly platformPolicy: PortableArchivePlatformPolicy;');
    expect(readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8')).toContain(
      'portableArchivePlatformPolicy: input.runtimePlatformPolicy.portableArchive,',
    );
    expect(portableCoordinator).toContain('dependencies.platformPolicy ?? baselinePortableArchivePlatformPolicy');
    expect(portableCoordinator).not.toContain('dependencies.platformPolicy ?? createPortableArchivePlatformPolicy()');
  });

  it('keeps the Windows checkpoint replacement barrier at one lifecycle owner', () => {
    const lifecycle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-stack-lifecycle.ts'), 'utf8');
    const windowsLifecycle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/windows-core-stack-lifecycle.ts'), 'utf8');
    const windowsOnlineRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/windows-online-backup-restore.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');
    const onlineRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/online-backup-restore.ts'), 'utf8');
    const runtimePolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-runtime-platform-policy.ts'), 'utf8');
    const windowsRuntime = readFileSync(join(repositoryRoot, 'apps/core/src/composition/windows-core-runtime-composition.ts'), 'utf8');
    const runningLifecycle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/running-core-lifecycle.ts'), 'utf8');

    expect(lifecycle).not.toContain('waitForWriteAheadLogCheckpoint');
    expect(lifecycle).not.toContain('drainWriteAheadLogCheckpoint');
    expect(windowsLifecycle.match(/drainWriteAheadLogCheckpoint/gu)).toHaveLength(1);
    expect(windowsLifecycle).toContain('const stopWriters = async (): Promise<void> => {');
    expect(windowsLifecycle).toContain('await Promise.allSettled(unsettled.map((owner) => Promise.resolve().then(owner.retire)))');
    expect(lifecycle).toContain(': () => Promise.all([input.durableWorkRunner.stop(), input.portableArchive.stop()]).then(() => undefined)');
    expect(lifecycle).not.toContain('closeForDatabaseReplacement: process.platform');
    expect(windowsLifecycle).toContain('ownerArtifactsClean');
    expect(root).not.toContain('settleDatabaseForReplacement');
    expect(root).not.toContain('process.platform');
    expect(root).not.toMatch(/\b(?:Windows|windows)\w*/u);
    expect(root).toContain('runtimePlatformPolicy.createComposition({');
    expect(root).toContain('await runtimeOwner.closeFailedIngress({ server: app, watcher: sessionEndWatcher });');
    expect(root).toContain('runtimeOwner.attachIngress({ server: app, watcher: sessionEndWatcher });');
    expect(runningLifecycle).not.toMatch(/process\.platform|windows-core-runtime|WindowsCoreRuntime/u);
    expect(runningLifecycle).not.toContain('requestShutdown');
    expect(runtimePolicy).toContain("return platformKind === 'windows' ? windowsCoreRuntimePlatformPolicy : baselineCoreRuntimePlatformPolicy;");
    expect(windowsRuntime).toContain('new WindowsCoreRuntimeRetirement({');
    expect(windowsRuntime).toContain('createWindowsOnlineBackupRestore({');
    expect(windowsRuntime).toContain('requireWindowsRunningCoreShutdown');
    expect(onlineRestore).not.toContain('windowsDatabaseReplacementDisposition');
    expect(windowsOnlineRestore).toContain(
      'retireStackDatabase: (stack, database, previous) => retireWindowsCoreStackDatabase(stack, requireWindowsSqliteCheckpointPort(database), previous)',
    );
    expect(windowsOnlineRestore).toContain('oldDatabaseDisposition = windowsDatabaseReplacementDisposition(oldStackRetirementReceipt)');
    expect(windowsOnlineRestore).not.toContain('previousDb.close()');
  });
});
