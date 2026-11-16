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
    const performancePlan = readFileSync(new URL('../../../../scripts/p2-performance-command-plan.mjs', import.meta.url), 'utf8');
    expect(platformPerformance).toContain('P2_PLATFORM_PERFORMANCE_GATE_PLAN');
    expect(performancePlan).toContain("gateFile: 'p2-lifecycle-gate.mjs'");
    expect(performancePlan).toContain("gateFile: 'p2-restore-gate.mjs'");
    for (const owner of [gate, portableGate, restoreGate]) {
      expect(owner).toContain('createP2GateRuntime({');
    }
    expect(runtime).toContain('requirePublishedNodeRuntime()');
    expect(runtime).toContain("join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs')");
    expect(runtime).toContain('spawnSync(executable, argumentsList');
    expect(runtime).toContain('packageManagerCommand(argumentsList, pnpmEntrypoint, nodeExecutable)');
    for (const owner of [gate, portableGate, restoreGate]) expect(owner).not.toContain("runtime: 'CURRENT'");
  });

  it('keeps the Quality/Hive startup elapsed gate ahead of the successful exit', () => {
    const rootPackage = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const performance = readFileSync(join(repositoryRoot, 'apps/core/performance/p2-cognition-quality.test.ts'), 'utf8');
    const runtime = readFileSync(join(repositoryRoot, 'apps/core/performance/read-model-performance-runtime.ts'), 'utf8');
    const performanceEntry = rootPackage.scripts?.['test:performance:p2-quality'] ?? '';

    expect(performance).toContain('await waitForHiveCurrentWithinBudget(core, HIVE_STARTUP_BUDGET_MS);');
    expect(performance).not.toContain("readiness === 'CURRENT'");
    expect(runtime.indexOf("readiness === 'FAILED'")).toBeLessThan(runtime.indexOf('elapsedMs > budgetMs'));
    expect(runtime.indexOf('elapsedMs > budgetMs')).toBeLessThan(runtime.indexOf("readiness === 'CURRENT'"));
    expect(performanceEntry.indexOf('src/architecture/p2-quality-performance-owner.test.ts')).toBeLessThan(
      performanceEntry.indexOf('performance/p2-cognition-quality.test.ts'),
    );
  });

  it('routes production startup and every bridge through the lifecycle control root', () => {
    const main = readFileSync(join(repositoryRoot, 'apps/core/src/main.ts'), 'utf8');
    const bridge = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'), 'utf8');
    const credentials = readFileSync(join(repositoryRoot, 'packages/contracts/src/credential-account.ts'), 'utf8');
    const effects = readFileSync(join(repositoryRoot, 'apps/core/src/composition/production-lifecycle-external-effects.ts'), 'utf8');
    const layout = readFileSync(join(repositoryRoot, 'apps/core/src/composition/install-layout.ts'), 'utf8');
    const offlineRestore = readFileSync(join(repositoryRoot, 'apps/core/src/composition/offline-restore.ts'), 'utf8');
    const databaseSwitchPolicy = readFileSync(join(repositoryRoot, 'apps/core/src/composition/database-switch-platform-policy.ts'), 'utf8');
    const codexMcp = readFileSync(join(repositoryRoot, 'apps/codex-connector/src/mcp-main.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');

    expect(main).toContain("const commands = ['open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset', 'upgrade']");
    expect(main).toContain("openControlCenter({ runtimeRoot: join(layout.controlRoot, 'runtime') }");
    expect(bridge).toContain("'Sapilume', 'control', 'runtime'");
    expect(bridge).toContain('readConnectorRuntimeDescriptor');
    expect(layout).toContain("dataDir: join(layout.controlRoot, 'runtime')");
    expect(effects).toContain('legacy ? input.layout.dataDir : managed.dataDir');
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
    const performanceEntry = readFileSync(join(repositoryRoot, 'apps/core/performance/source-runtime-entry.ts'), 'utf8');
    const hiveFixture = readFileSync(join(repositoryRoot, 'apps/core/performance/hive-performance-fixture.ts'), 'utf8');

    expect(main).not.toMatch(/export\s+(?:\*|\{[^}]*\bstartCore\b[^}]*\})\s+from\s+['"]\.\/composition\/root\.js['"]/u);
    expect(performanceCore).toContain("from './build/source-runtime.mjs'");
    expect(performanceCore).not.toMatch(/from ['"]\.\.\/dist\/(?:composition|platform)\//u);
    expect(performanceEntry).toContain("export { startCore } from '../src/composition/root.js'");
    expect(performanceEntry).toContain("export { openControlCenter } from '../src/composition/control-center-launcher.js'");
    expect(performanceEntry).toContain("export { coreRuntimePlatformPolicyFor } from '../src/composition/core-runtime-platform-policy.js'");
    expect(performanceEntry).toContain("export { FakePlatformAdapter } from '../src/platform/platform-adapter.js'");
    expect(performanceCore).toContain("coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform)");
    expect(performanceCore).toContain('startCore({ dataDir, port, platform, runtimePlatformPolicy, autoOpen: false');
    expect(performanceCore).not.toContain('dist/development-executable/core/main.mjs');
    const ownersSettledBeforeDigest = new RegExp(
      [
        String.raw`if \(qualityState === 'CURRENT'\) await convergeQualityOwner\(database\);`,
        String.raw`[\s\S]*?history\.advance\(page\.after, page\.rows\);`,
        String.raw`[\s\S]*?return await canonicalHiveOwnerDigest\(database\);`,
      ].join(String.raw`\s*`),
      'u',
    );
    expect(hiveFixture).toMatch(ownersSettledBeforeDigest);
    expect(hiveFixture.match(/await convergeQualityOwner\(database\)/gu)).toHaveLength(1);
  });

  it('keeps Agent history discovery incremental, bounded and cancellation-aware at each owner', () => {
    const claude = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/claude-code/claude-code-native-history-source.ts'), 'utf8');
    const cline = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/cline/cline-native-history-source.ts'), 'utf8');
    const codex = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/codex/codex-rollout-history-source.ts'), 'utf8');

    for (const owner of [claude, cline, codex]) {
      expect(owner).toContain('await opendir(');
      expect(owner).not.toMatch(/\breaddir(?:Sync)?\s*\(/u);
      expect(owner).not.toContain('Dirent[]');
    }
    expect(claude).toMatch(/for \(;;\) \{\s*assertLive\(input\);\s*const entry = await entries\.read\(\);/u);
    expect(claude).toContain('visitedEntries > MAX_DISCOVERY_ENTRIES');
    expect(claude).toContain('directories.length > MAX_PENDING_DIRECTORIES');
    expect(cline).toMatch(/for \(;;\) \{\s*assertLive\(input\);\s*const entry = await entries\.read\(\);/u);
    expect(cline).toContain('visitedEntries > MAX_DISCOVERY_ENTRIES');
    expect(codex).toMatch(/for \(;;\) \{\s*checkBoundary\(input\);\s*const entry = await entries\.read\(\);/u);
    expect(codex).toContain('visitedEntries > ROLLOUT_MAX_ENTRIES');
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
    expect(windowsPerformance).toContain('const hostPlatform = createDefaultPlatformAdapter();');
    expect(windowsPerformance).toContain('const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(hostPlatform.kind);');
    expect(windowsPerformance).toContain('databasePolicy: runtimePlatformPolicy.database');
    expect(windowsPerformance).toContain('readModelPublication: runtimePlatformPolicy.readModelPublication');
    expect(windowsPerformance).toContain('hostPlatform.createCoreLauncher(hostPlatform.resolveInstallLayout(process.env, installationRoot))');
    expect(windowsPerformance).not.toMatch(/windowsPortableArchiveCryptoPolicy|windowsReadModelPublication|serviceKind:\s*'macos-launch-agent'/u);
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
    expect(windowsTaskContract).not.toContain('Sapilume.CredentialManager.Mutation');
    expect(windowsNative.match(/Sapilume\.CredentialManager\.Mutation/gu)).toHaveLength(1);
    expect(windowsNative).toContain('put_MultipleInstances(TASK_INSTANCES_QUEUE)');
    expect(windowsNative).toContain('put_ExecutionTimeLimit(execution_time_limit.get())');
    expect(windowsNative).toContain('trigger.get()->put_ExecutionTimeLimit(trigger_time_limit.get())');
    expect(windowsNative).toContain('put_DisallowStartIfOnBatteries(VARIANT_FALSE)');
    expect(windowsNative).toContain('put_StopIfGoingOnBatteries(VARIANT_FALSE)');
  });

  it('projects platform and source-format copy from their canonical owners', () => {
    const windowsPlatform = readFileSync(join(repositoryRoot, 'apps/core/src/platform/windows-platform.ts'), 'utf8');
    const macosPlatform = readFileSync(join(repositoryRoot, 'apps/core/src/platform/macos-platform.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');
    const server = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/loopback-http/server.ts'), 'utf8');
    const platformCopy = readFileSync(join(repositoryRoot, 'apps/control-center/src/i18n/platform-copy.ts'), 'utf8');
    const backup = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/backup-restore/BackupRestorePanel.tsx'), 'utf8');
    const modelRoles = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/settings/ModelRolesPanel.tsx'), 'utf8');
    const fileImport = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/file-import/FileImportPanel.tsx'), 'utf8');

    expect(windowsPlatform).toContain("readonly credentialStoreLabel = 'Credential Manager'");
    expect(macosPlatform).toContain("readonly credentialStoreLabel = 'Keychain'");
    expect(root).toContain('credentialStoreLabel: platform.credentialStoreLabel');
    expect(server).toContain('platform: options.platform');
    expect(platformCopy).toContain("platform.kind === 'macos' ? key : PLATFORM_COPY_KEYS[key]");
    expect(backup).toContain("platformCopy('backupHint', locale, platform)");
    expect(modelRoles.match(/platform=\{platform\}/gu)).toHaveLength(5);
    expect(fileImport).toContain('SOURCE_IMPORT_FORMATS.map(');
    expect(fileImport).toContain('FORMAT_SEMANTIC_KEYS[format.parserId]');
    expect(`${platformCopy}\n${backup}\n${modelRoles}`).not.toMatch(/navigator\.(?:platform|userAgent)|process\.platform/u);
  });

  it('keeps model profile async adoption bound to role, entity, generation and request lifetime', () => {
    const card = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/settings/ModelProfileCard.tsx'), 'utf8');
    const editor = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/settings/model-profile-editor.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/settings/ModelProfileCard.test.tsx'), 'utf8');
    const client = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/model-profile-client.ts'), 'utf8');
    const clientOracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/vertical-clients-commands.test.ts'), 'utf8');

    expect(editor).toContain('readonly role: ModelRole');
    expect(editor).toContain('editor.role === role && editor.dirty');
    expect(editor).toContain('function sameProfileVersion(');
    expect(editor).toContain('profile.generation < submitted.profile.generation');
    expect(editor).toContain('if (editor === submitted || !editor.dirty) return modelProfileEditor(profile, role)');
    expect(card).toContain("type AsyncOwner = 'profile' | 'qualification' | 'vector'");
    expect(card).toContain('const inputSupersedesEditor = inputChanged && !inputMatchesEditor');
    expect(card).toContain('renderedProfile.current = { role, profileId, generation: profileGeneration }');
    expect(card).toContain('current.generation === requestProfile.generation');
    expect(card).toContain('current.controller?.abort()');
    expect(card).toContain('const controller = cancellable ? new AbortController() : null');
    expect(card).toContain('requestOwners.current[owner].sequence === sequence');
    expect(card.match(/adoptModelProfileResult\(/gu)).toHaveLength(4);
    for (const action of ["run('save', 'profile'", "run('smoke', 'profile'", "run('activate', 'profile'", "run(`grant-${purpose}`, 'profile'"]) {
      expect(card).toContain(action);
    }
    expect(card).toContain("run('rebuild', 'vector'");
    expect(card).toContain("beginRequest('qualification', true)");
    expect(card).toContain('.vectorIndexStatus(request.signal)');
    expect(card).toMatch(/modelProfileById\(role, submitted\.profile\.profileId\);\s*if \(!request\.accepts\(\)\) return;/u);
    expect(card).toMatch(/qualifyEvidenceAnswer\(modelIdentityKind\);\s*if \(!request\.accepts\(\)\) return;/u);
    expect(card).toMatch(/rebuildVectorIndex\(\);\s*if \(!request\.accepts\(\)\) return;/u);
    expect(card).not.toContain('.then(setVectorStatus)');
    expect(client).toContain('vectorIndexStatus(signal?: AbortSignal)');
    expect(client).toContain("this.transport.read(VectorIndexStatusResponseSchema, '/api/v1/vector-index', undefined, signal)");
    expect(clientOracle).toContain('forwards vector status cancellation through the typed read boundary');
    for (const behavior of [
      'keeps edits made after a $role save submission and advances its CAS generation',
      'keeps the newer profile command result when save and smoke return in reverse order',
      'keeps a newer $role draft while hydrating the granted profile',
      'does not let an obsolete qualification command overwrite a newer profile qualification read',
      'adopts only the newest vector read when profile generations return in reverse order',
      'does not let an obsolete rebuild result overwrite a newer profile generation status',
      'does not let an in-flight vector poll overwrite a newer rebuild result',
      'aborts an in-flight vector read and ignores its late result after unmount',
    ]) {
      expect(oracle).toContain(behavior);
    }
  });

  it('keeps browser request deadlines and cancellation active through response body consumption', () => {
    const transport = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/transport.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/vertical-clients.test.ts'), 'utf8');

    expect(transport).toContain('const reader = response.body.getReader()');
    expect(transport).toContain('void reader.cancel(reason).catch(() => undefined)');
    expect(transport).toContain('return await consume(response, controller.signal)');
    expect(transport).toContain('if (signal.aborted) throw error');
    expect(transport).toMatch(/options\.responseReceived\?\.\(\);\s*return await consume\(response, controller\.signal\);/u);
    expect(transport.indexOf('return await consume(response, controller.signal)')).toBeLessThan(transport.indexOf('globalThis.clearTimeout(timeout)'));
    expect(transport).not.toContain('return await fetch(url, { ...init, signal: controller.signal })');
    for (const behavior of [
      'does not replay a bootstrap ticket after headers arrive and its response body times out',
      'propagates external cancellation through a headers-ready response body and cancels its stream',
      'preserves external cancellation through error response body normalization',
      'keeps the read deadline active until a headers-ready success body is consumed',
      'keeps the unknown-commit deadline through an error body and releases the same-resource queue',
    ]) {
      expect(oracle).toContain(behavior);
    }
  });

  it('keeps the empty-cascade E2E observer on the canonical source delete-status route', () => {
    const client = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/sources-client.ts'), 'utf8');
    const server = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/loopback-http/sources-routes.ts'), 'utf8');
    const inspector = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/sources/SourceInspectorContent.tsx'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'tests/e2e/f1-cognition-loop.spec.ts'), 'utf8');

    expect(client).toContain("suffix: '/delete-status'");
    expect(client).toContain('sourceDeleteStatusPath(sourceId)');
    expect(server).toContain("app.get('/api/v1/sources/:sourceId/delete-status'");
    expect(inspector.match(/sourceDeleteStatus\(result\.sourceId\)/gu)).toHaveLength(1);
    expect(oracle).toContain("import { SOURCE_DELETE_STATUS_ROUTE } from '../../apps/control-center/src/api/sources-client'");
    expect(oracle).toContain('await expect.poll(() => deleteStatusReads).toBe(1)');
    expect(oracle).toContain('await expect.poll(() => deleteStatusReads).toBe(statusReadsBeforeReopen + 1)');
    expect(oracle).toContain('await expect.poll(() => deleteStatusReads > statusReadsBeforeCommit).toBe(true)');
    expect(oracle).toContain('expect(deleteStatusReads).toBe(settledStatusReads)');
    expect(oracle).not.toContain('/deletion-status');
  });

  it('keeps command rejection, unknown outcomes and receipt recovery as distinct UI facts', () => {
    const transport = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/transport.ts'), 'utf8');
    const formatter = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/command-error.ts'), 'utf8');
    const messages = readFileSync(join(repositoryRoot, 'apps/control-center/src/i18n/messages.ts'), 'utf8');
    const cognition = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'), 'utf8');
    const backup = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/backup-restore/BackupRestorePanel.tsx'), 'utf8');
    const e2e = readFileSync(join(repositoryRoot, 'tests/e2e/f1-cognition-loop.spec.ts'), 'utf8');

    expect(transport).toContain('throw new ApiCommandOutcomeUnknown(path, error)');
    expect(transport.match(/commandOutcomeUnknown: true/gu)).toHaveLength(2);
    expect(formatter).toContain('error.status >= 400 && error.status < 500');
    expect(formatter).toContain("presentation.recovery === 'IDEMPOTENT_RECEIPT'");
    expect(messages).toContain('commandRejected:');
    expect(messages).toContain('commandOutcomeUnknown:');
    expect(messages).toContain('commandOutcomeRecovering:');
    expect(messages).not.toContain('commandTimedOut:');
    expect(cognition).toContain("commandErrorText(actionError, locale, { recovery: 'IDEMPOTENT_RECEIPT' })");
    expect(e2e).toContain("await expect(correctionDialog.getByRole('alert')).toContainText('idempotent receipt')");
    expect(backup).toContain('commandErrorText(error, locale)');
    expect(backup).not.toContain('IDEMPOTENT_RECEIPT');
  });

  it('keeps keyboard and focus ownership inside the active Inspector or native Dialog layer', () => {
    const shell = readFileSync(join(repositoryRoot, 'apps/control-center/src/app/AppShell.tsx'), 'utf8');
    const inspector = readFileSync(join(repositoryRoot, 'apps/control-center/src/app/inspector/InspectorPanel.tsx'), 'utf8');
    const dialog = readFileSync(join(repositoryRoot, 'apps/control-center/src/components/Dialog.tsx'), 'utf8');
    const cognition = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'tests/e2e/f1-cognition-loop.spec.ts'), 'utf8');

    expect(dialog).toContain("root?.querySelector('dialog[open]') !== null");
    expect(shell).toContain('if (inspectorOpen || hasOpenDialog(document)) return;');
    expect(shell).toContain('inert={inspectorOpen}');
    expect(inspector).toContain("event.key === 'Escape' && !hasOpenDialog(panel.current)");
    expect(inspector).toContain("event.key !== 'Tab' || hasOpenDialog(panel.current)");
    expect(cognition).not.toMatch(/const closeAction = \(\) => \{\s*if \(actionBusy\) return;/u);
    expect(cognition).toContain('closeDisabled={actionBusy}');
    expect(cognition).toContain('onClose={closeAction}');
    expect(oracle).toContain("await expect(page.locator('[data-app-shell]')).toHaveAttribute('inert', '')");
    expect(oracle).toContain('await expect(confirmAction).toBeDisabled()');
    expect(oracle).toContain("await expect(page.getByRole('searchbox', { name: 'Global search' })).toBeFocused()");
  });

  it('binds replaceable dialog, directory and configuration reads to one abortable request identity', () => {
    const dialog = readFileSync(join(repositoryRoot, 'apps/control-center/src/components/Dialog.tsx'), 'utf8');
    const sourceClient = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/sources-client.ts'), 'utf8');
    const sourceInspector = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/sources/SourceInspectorContent.tsx'), 'utf8');
    const sourceView = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/sources/SourceInspectorView.tsx'), 'utf8');
    const conversation = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/conversation-history/ConversationHistoryPanel.tsx'), 'utf8');
    const backup = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/backup-restore/BackupRestorePanel.tsx'), 'utf8');
    const directoryClient = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/directory-bindings-client.ts'), 'utf8');
    const directoryPanel = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx'), 'utf8');
    const directoryRoutes = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/loopback-http/directory-bindings-routes.ts'), 'utf8');
    const directoryService = readFileSync(join(repositoryRoot, 'apps/core/src/application/source-directory-sync.ts'), 'utf8');
    const directoryOwner = readFileSync(join(repositoryRoot, 'apps/core/src/modules/source-evidence/source-directory-bindings.ts'), 'utf8');
    const directoryFs = readFileSync(join(repositoryRoot, 'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts'), 'utf8');
    const configurationClient = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/user-control-client.ts'), 'utf8');
    const configurationPanel = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/settings/ConfigurationCatalogPanel.tsx'), 'utf8');

    expect(dialog).toContain('closeDisabled = false');
    expect(dialog).toContain('if (!closeDisabled) onClose();');
    expect(dialog).toContain('disabled={closeDisabled}');
    expect(sourceClient).toMatch(/sourceDeletePreview\([\s\S]*signal\?: AbortSignal[\s\S]*'POST',\s*signal/u);
    expect(sourceClient).toMatch(/sourceDeletePreviewItems\([\s\S]*signal\?: AbortSignal[\s\S]*queryOf\([\s\S]*signal/u);
    expect(sourceInspector).toContain('deleteDialogRequest.current?.abort();');
    expect(sourceInspector).toContain('deleteDialogRequest.current !== controller || controller.signal.aborted');
    expect(sourceView).toContain('closeDisabled={input.deleteCommitBusy}');
    expect(conversation).toContain('onClose={() => setPreview(null)}');
    expect(conversation).not.toContain('onClose={() => !busy && setPreview(null)}');
    expect(backup).not.toMatch(/const closeConfirmation = \(\) => \{\s*if \(busy\) return;/u);
    expect(directoryClient).toContain("await this.transport.command('/api/v1/directory-bindings/preview', { rootPath }, 'POST', signal)");
    expect(directoryPanel).toContain('const previewRequest = useRef<AbortController | null>(null);');
    expect(directoryPanel).toContain('bindingsRequest.current !== controller || controller.signal.aborted');
    expect(directoryPanel).toContain('entriesRequest.current !== controller || expandedIdRef.current !== bindingId || controller.signal.aborted');
    expect(directoryPanel).toContain('if (retireEpoch.current === epoch)');
    expect(directoryRoutes).toContain("'requireWebSession' | 'requestSignal'");
    expect(directoryRoutes).toContain('signal: requestSignal(request)');
    expect(directoryService).toContain('readonly signal?: AbortSignal');
    expect(directoryOwner).toContain('input.signal?.throwIfAborted();');
    expect(directoryOwner).toContain('signal: input.signal');
    expect(directoryFs).toContain('readonly signal?: AbortSignal;');
    expect(directoryFs.match(/input\.signal\?\.throwIfAborted\(\);/gu)?.length).toBeGreaterThanOrEqual(5);

    expect(configurationClient).toContain('queryOf({ key, cursor: input.cursor ?? undefined, limit: input.limit }),\n      signal,');
    expect(configurationClient).toContain("this.transport.read(ConfigurationCatalogResponseSchema, '/api/v1/configuration/catalog', undefined, signal)");
    expect(configurationPanel).toContain('const catalogRequest = useRef<AbortController | null>(null);');
    expect(configurationPanel).toContain('catalogRequest.current !== controller || controller.signal.aborted');
    expect(configurationPanel).toContain('const historyRequest = useRef<AbortController | null>(null);');
    expect(configurationPanel).toContain('historyKeyRef.current !== key');
    expect(configurationPanel).toContain('historyRequest.current !== controller || historyKeyRef.current !== key || controller.signal.aborted');
  });

  it('binds every Inspector state and asynchronous result to the complete descriptor identity', () => {
    const model = readFileSync(join(repositoryRoot, 'apps/control-center/src/inspector/inspector-model.ts'), 'utf8');
    const outlet = readFileSync(join(repositoryRoot, 'apps/control-center/src/app/inspector/InspectorOutlet.tsx'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'tests/e2e/f1-cognition-loop.spec.ts'), 'utf8');

    expect(model).toContain('return writeInspectorDescriptor(new URLSearchParams(), descriptor).toString();');
    expect(outlet).toContain('<InspectorPanel key={`${inspectorDescriptorIdentity(descriptor)}:${revision}`} />');
    expect(oracle).toContain("'Late A context turn'");
    expect(oracle).toContain("expect(Object.keys(storedCommands)).toEqual(['cognition-b'])");
    expect(oracle).toContain("await expect(correctionDialog.getByRole('textbox', { name: 'Corrected statement', exact: true })).toHaveValue('A local draft')");
  });

  it('binds Cognition command recovery to the exact browser session generation across restore', () => {
    const pointer = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/cognition-command-resume.ts'), 'utf8');
    const cognition = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'), 'utf8');
    const systemClient = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/system-client.ts'), 'utf8');
    const clientOracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/api/vertical-clients.test.ts'), 'utf8');
    const e2e = readFileSync(join(repositoryRoot, 'tests/e2e/control-center-operations.spec.ts'), 'utf8');

    expect(pointer).toContain('readonly sessionId: string;');
    expect(pointer).toContain("return { kind: command.sessionId === sessionId ? 'RESUME' : 'RECONFIRM', command };");
    expect(cognition).toContain('const resume = cognitionCommandResume(cognitionId, session.sessionId);');
    expect(cognition).toMatch(/if \(resume\.kind === 'RECONFIRM'\) \{\s*setReconfirmationCommand\(command\);\s*return;/u);
    expect(cognition).toContain('sessionId: session.sessionId,');
    expect(cognition).not.toContain('resumableCognitionCommand');
    expect(systemClient).toMatch(/BackupRestoreResponseSchema\.parse[\s\S]*this\.transport\.adoptRestoredSession\(result\.session, result\.cleanupPending\);/u);
    expect(clientOracle).toContain('keeps the current browser session identity when restore is rejected before publication');
    expect(e2e).toContain('a restored browser session requires explicit confirmation before replaying an older Cognition command');
    expect(e2e).toContain('expect(receiptReads).toBe(0);');
    expect(e2e).toContain('expect(commandPosts).toBe(0);');
    expect(e2e).toContain("expect(submittedCommandKey).not.toBe('pre-restore-command-key')");
  });

  it('keeps DisplayCache generation adoption and physical cleanup inside one storage owner', () => {
    const cache = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/indexed-display-cache.ts'), 'utf8');
    const policy = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/display-cache-policy.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/indexed-display-cache.test.ts'), 'utf8');
    const e2e = readFileSync(join(repositoryRoot, 'tests/e2e/control-center-onboarding.spec.ts'), 'utf8');

    expect(policy).toContain("export const CACHE_CONDITION_KEY = '\\u0000sapilume-display-cache-condition';");
    expect(cache).not.toContain('const CACHE_CONDITION_KEY =');
    expect(cache).toContain("} from './display-cache-policy';");
    expect(cache).toContain('const touched = await this.backend.touch<T>(cacheKey, nowMs, signal);');
    expect(cache).toContain('if (touched === null) return null;');
    expect(cache).not.toContain('await this.backend.put(accessed);');
    expect(cache).toContain('if (conditionVersion(this.condition) !== expectedVersion || !conditionAccepts(this.condition, record.key)) return false;');
    expect(cache).toContain('if (!conditionAccepts(persistedCondition as DisplayCacheCondition, record.key)) return;');
    expect(cache).toContain('if (conditionVersion(persistedCondition) !== expectedVersion) return;');
    expect(cache).toContain('if (conditionVersion(request.result) !== expectedVersion) return;');
    expect(cache).toContain('await this.backend.reconcile(installation, userId, sessionId, descriptors, nowMs, expectedVersion, signal);');
    expect(cache).toContain('await this.backend.purge(input);');
    expect(cache).not.toContain('const existing = await this.records();');
    expect(cache).not.toMatch(/tombstone/iu);
    expect(oracle).toContain('does not resurrect a record when purge commits between read and its access touch');
    expect(oracle).toContain('rejects a delayed old-generation write without deleting the adopted generation');
    expect(e2e).toContain('DisplayCache keeps purge and generation adoption ahead of delayed native IndexedDB reads and writes');
    expect(e2e).toContain("database.transaction(['records', 'latest'], 'readonly')");
    expect(e2e).toContain('expect(settled.latest.some((entry) => entry.cacheKey === oldCacheKey)).toBe(false);');
  });

  it('binds every DisplayCache latest pointer to the requested lookup identity', () => {
    const cache = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/indexed-display-cache.ts'), 'utf8');
    const policy = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/display-cache-policy.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/indexed-display-cache.test.ts'), 'utf8');
    const e2e = readFileSync(join(repositoryRoot, 'tests/e2e/control-center-onboarding.spec.ts'), 'utf8');

    expect(policy.match(/export function latestPointerMismatches\(/gu)).toHaveLength(1);
    expect(cache.match(/latestPointerMismatches\(/gu)).toHaveLength(2);
    expect(cache).toContain("const transaction = db.transaction([CACHE_LATEST_STORE, CACHE_STORE], 'readwrite');");
    expect(cache).toContain('if (record === undefined || latestPointerMismatches(record, lookupKey, cacheKey)) {');
    expect(cache).toContain('const candidate = decodeIndexedRecord<T>(record.result);');
    expect(cache).toContain('if (candidate === null || latestPointerMismatches(candidate, lookupKey, cacheKey)) {');
    expect(cache.match(/latest\.delete\(lookupKey\)/gu)).toHaveLength(2);
    expect(oracle).toContain('fails closed and removes only a stale latest pointer when its record identity is missing or mismatched');
    expect(e2e).toContain('DisplayCache rejects a mismatched latest pointer without deleting the pointed query');
  });

  it('invalidates Quality from the atomic consolidation operation transition owner', () => {
    const owner = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/cognition-operation-store.ts'), 'utf8');
    const repository = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/cognition-repository.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/global-cognition-quality.test.ts'), 'utf8');

    expect(owner).toContain('return this.db.transaction(() => {');
    expect(owner).toContain('this.recordOperationProjectionChange(operationId, changedAtMs);');
    expect(owner).toContain('this.invalidateQualityForConsolidationTransition(operationId, changedAtMs);');
    expect(owner).toContain("WHERE operation_id=? AND operation_kind='CONSOLIDATION'");
    expect(owner).toContain("sweep_token=NULL, sweep_stage='IDLE', scan_after_key=NULL,");
    expect(owner).toContain("this.db.run('DELETE FROM cg_quality_evaluation_seen');");
    expect(owner).not.toContain('recordWorkshopChange');
    expect(repository).toContain('this.recordOperationProjectionChange(changed.operation_id, changedAtMs);');
    expect(oracle).toContain('restarts a multi-claim sweep when a consolidation transition invalidates its input');
    expect(oracle).toContain('opens and resolves a consolidation failure after only real operation transitions change');
    expect(oracle).toContain('does not invalidate Quality for an ordinary interpretation transition');
    expect(oracle).toContain('rolls back a consolidation transition when its Quality invalidation cannot commit');
  });

  it('invalidates Sources from the atomic Cognition operation state owner', () => {
    const owner = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/cognition-operation-store.ts'), 'utf8');
    const maintenance = readFileSync(join(repositoryRoot, 'apps/core/src/support/read-models/read-model-maintenance.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/core/src/support/read-models/global-read-models.test.ts'), 'utf8');

    expect(owner.match(/this\.recordSourceOperationChange\(operationId, changedAtMs\);/gu)).toHaveLength(1);
    expect(owner).toContain('this.recordSourceOperationChange(record.operationId, record.createdAtMs);');
    expect(owner).toContain('JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id');
    expect(owner).toContain("space: 'sources'");
    expect(owner).toContain("ownerKind: 'SOURCE'");
    expect(maintenance).toContain("receipt.space === 'sources' && receipt.ownerKind === 'SOURCE'");
    expect(maintenance).not.toContain("receipt.space === 'sources' && receipt.ownerKind === 'OPERATION'");
    expect(oracle).toContain('reprojects Sources after a real operation is created and completed without duplicate terminal deltas');
    expect(oracle).toContain('reprojects Sources after a real operation fails');
    expect(oracle).toContain('rolls back operation creation when its Sources projection receipt cannot commit');
  });

  it('schedules read-model convergence only after the current query read settles', () => {
    const hook = readFileSync(join(repositoryRoot, 'apps/control-center/src/display-cache/use-read-model-convergence.ts'), 'utf8');
    const sources = readFileSync(join(repositoryRoot, 'apps/control-center/src/pages/SourcesPage.tsx'), 'utf8');
    const workshop = readFileSync(join(repositoryRoot, 'apps/control-center/src/pages/CognitionWorkshopPage.tsx'), 'utf8');
    const hive = readFileSync(join(repositoryRoot, 'apps/control-center/src/pages/CognitionHivePage.tsx'), 'utf8');
    const garden = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/garden/GardenExperience.tsx'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'apps/control-center/src/features/garden/GardenExperience.convergence.test.tsx'), 'utf8');

    expect(hook).toContain("if (readiness !== 'UPDATING' || busy || !visible) return undefined;");
    expect(hook).toContain('retryAfterMs = READ_MODEL_CONVERGENCE_POLL_MS');
    expect(hook).toContain('window.setTimeout(() => setRevision((current) => current + 1), retryAfterMs)');
    expect(hook).toContain("document.addEventListener('visibilitychange', update)");
    expect(hook).toContain('[busy, queryIdentity, readiness, retryAfterMs, revision, visible]');
    expect(hook).not.toContain('setInterval');
    expect(sources).toContain('useReadModelConvergence(data?.readModel.readiness ?? null, busy || commandBusy, resetKey)');
    expect(workshop).toContain('useReadModelConvergence(data?.readModel.readiness ?? null, busy, resetKey)');
    expect(sources).toContain('if (!convergence.visible)');
    expect(workshop).toContain('if (!convergence.visible)');
    expect(hive).toContain('    tileBusy,\n    tileIdentity,\n    retryDelay,');
    expect(hive).toContain("useReadModelConvergence(listError !== null ? 'FAILED' : (list?.readModel.readiness ?? null), listBusy, cacheRevision)");
    expect(hive).toContain("`${cacheRevision}:${tileKey ?? 'no-tile'}`");
    expect(hive.match(/if \(!convergence\.visible/gu)).toHaveLength(1);
    expect(hive.match(/if \(!listConvergence\.visible/gu)).toHaveLength(1);
    expect(garden).toContain('useReadModelConvergence(summary?.readModel.readiness ?? null, summaryBusy, revision)');
    expect(garden).toContain('if (!convergence.visible)');
    expect(garden).toContain('.finally(() => active && setSummaryBusy(false));');
    expect(oracle).toContain('lets a 400ms healthy read settle before scheduling the next poll');
    expect(oracle).toContain('expect(maxInFlight).toBe(1);');
    expect(oracle).toContain('aborts the one admitted read and removes its timer on unmount');
  });

  it('keeps the E2E credential broker single-frame protocol bounded and shutdown-owned', () => {
    const protocol = readFileSync(join(repositoryRoot, 'tests/e2e/credential-broker-protocol.mjs'), 'utf8');
    const client = readFileSync(join(repositoryRoot, 'tests/e2e/credential-broker-client.mjs'), 'utf8');
    const server = readFileSync(join(repositoryRoot, 'tests/e2e/credential-broker.mjs'), 'utf8');

    expect(protocol).toContain('CREDENTIAL_BROKER_FRAME_MAX_BYTES = 64 * 1024');
    expect(protocol).toContain('CREDENTIAL_BROKER_REQUEST_DEADLINE_MS = 5_000');
    for (const consumer of [client, server]) {
      expect(consumer).toContain('CREDENTIAL_BROKER_FRAME_MAX_BYTES');
      expect(consumer).toContain('CREDENTIAL_BROKER_REQUEST_DEADLINE_MS');
      expect(consumer).toContain('let buffer = Buffer.alloc(0)');
      expect(consumer).toContain('receivedBytes += chunk.byteLength');
      expect(consumer).not.toContain("setEncoding('utf8')");
    }
    expect(client).toContain("connection.once('end', onEnd)");
    expect(client).toContain("connection.once('close', onClose)");
    expect(client).toContain("'CREDENTIAL_BROKER_RESPONSE_INVALID'");
    expect(server).toContain('const activeConnections = new Set()');
    expect(server.indexOf('frame = encodeCredentialBrokerFrame(payload)')).toBeLessThan(server.indexOf('completed = true'));
    expect(server).toContain('for (const connection of activeConnections) connection.destroy()');
  });

  it('keeps the exact Windows owner-only DACL inside the shared native owner', () => {
    const filesystemDiscipline = readFileSync(join(repositoryRoot, 'apps/core/src/composition/fs-target-discipline.ts'), 'utf8');
    const portableScratchDiscipline = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-scratch-discipline.ts'), 'utf8');
    const bridgeSafeFiles = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/src/safe-files.ts'), 'utf8');
    const windowsNative = productionFiles(join(repositoryRoot, 'packages/agent-connector-bridge/native')).map(sourceText).join('\n');
    const ownerEntries = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/native/secure_files_windows_owner_entries.cc'), 'utf8');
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
    expect(ownerEntries).toContain('GetFileInformationByHandleEx(directory, information_class');
    expect(ownerEntries).toContain('information_class = restart ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo;');
    expect(ownerEntries).not.toMatch(/GetFinalPathNameByHandleW|FindFirstFileW|FindNextFileW/u);
  });

  it('keeps the explicit non-Windows branches at their canonical owners', () => {
    const lifecycle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-stack-lifecycle.ts'), 'utf8');
    const database = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database.ts'), 'utf8');
    const windowsDatabase = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/windows-sqlite-database.ts'), 'utf8');
    const checkpointDatabase = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/checkpoint-sqlite-database.ts'), 'utf8');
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
    expect(windowsDatabase).toContain('export class WindowsSqliteDatabase extends CheckpointSqliteDatabase');
    expect(checkpointDatabase).toContain('export class CheckpointSqliteDatabase extends SqliteDatabase');
    expect(checkpointDatabase).toContain('enableAutomaticWriteAheadLogCheckpoints(): void');
    expect(checkpointDatabase).toContain('async waitForWriteAheadLogCheckpoint(signal?: AbortSignal): Promise<void>');
    expect(windowsDatabase).toContain('async drainWriteAheadLogCheckpoint(): Promise<void>');
    expect(windowsDatabase).toContain('initializeTransientScratchDatabaseDriver(driver, input)');
    expect(windowsDatabase).toContain("driver.pragma('synchronous = OFF')");
    expect(database).toContain("driver.pragma('temp_store = MEMORY')");
    expect(database).toContain("driver.pragma('temp_store', { simple: true }) !== 2");
    expect(baselineWriterOpen).toContain('initializeSqliteWriterDriver(driver, busyTimeoutMs)');
    expect(windowsDatabase).not.toContain("driver.pragma('temp_store = MEMORY')");
    expect(windowsDatabase).toContain('backupPageBatch(pageSizeBytes, BACKUP_COPY_BATCH_BYTES)');
    expect(checkpointDatabase).toContain('const burst = new CheckpointBurst(generation);');
    expect(windowsDatabase).toContain('prepareWindowsSqliteBackupTarget({');
    expect(windowsDatabase).toContain('closeRetiredWriteAheadLog(): WindowsClosedWriteAheadLogReceipt');
    expect(checkpointBurst).toContain('SQLITE_CHECKPOINT_BURST_ATTEMPT_LIMIT = 2');
    expect(backupProcess).toContain('spawnDatabaseChild({');
    expect(backupProcess).toContain("owner: 'BACKUP'");
    expect(backupEntry).toContain('assertWindowsSqliteReservedBackupTarget(target)');
    expect(backupEntry.match(/assertWindowsSqliteBackupTargetIdentityUnchanged\(target\)/gu)).toHaveLength(2);
    expect(childSupervisor).toContain("const CHILD_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const;");
    expect(childSupervisor).toContain('detached: false');
    expect(backupTarget).toContain('destinationPaths.map((path) => () => {');
    expect(backupTarget).toContain('physicalFiles.length !== 1');
    expect(physicalFiles).toContain("WINDOWS_SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal']");
    expect(databasePlatformPolicy).toContain("if (platformKind === 'windows' || platformKind === 'win32') return windowsDatabasePlatformPolicy;");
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
    expect(readModelStack).toContain('readModelMaintenance: new ReadModelMaintenance({');
    expect(readModelStack).toContain('receiptBatchLimits: input.publication.receiptBatchLimits');
    expect(coreStack).toContain('const { database, readModelPublication, directoryFileRead: fileRead } = deps;');
    expect(coreStack).toContain('publication: readModelPublication,');
    expect(coreStack).toContain('const readModelStore = new ReadModelStore(database);');
    expect(coreStack).toContain('processes: cliProcesses,');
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
    expect(stableLauncher).toContain('if (environment !== undefined) policy.assertAllocationReexecutionAvailable()');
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

  it('keeps backup integrity child deadline, cancellation and close settlement at the bounded child owner', () => {
    const integrity = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-integrity.ts'), 'utf8');
    const backup = readFileSync(join(repositoryRoot, 'apps/core/src/composition/backup-restore.ts'), 'utf8');
    const boundedChild = readFileSync(join(repositoryRoot, 'apps/core/src/composition/bounded-child-process.ts'), 'utf8');
    const routes = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/loopback-http/system-routes.ts'), 'utf8');

    expect(integrity).toContain("from '../../composition/bounded-child-process.js'");
    expect(integrity).not.toMatch(/node:child_process|\bspawn\s*\(/u);
    expect(integrity).toContain("if (process.platform !== 'win32') return DATABASE_INTEGRITY_CHECK_DEADLINE_MS;");
    expect(backup).toContain('deadlineMs: databaseIntegrityCheckDeadlineMs(statSync(databasePath).size)');
    expect(backup).toContain('databaseFileIntegrityOk(snapshotPath, integrityCheckOptions(snapshotPath, signal))');
    expect(backup).toContain('databaseFileIntegrityOk(stagingPath, integrityCheckOptions(stagingPath, signal))');
    expect(boundedChild).toContain("const onAbort = (): void => terminate('ABORT');");
    expect(boundedChild).toContain("child.once('close'");
    expect(routes).toContain('signal: requestSignal(request)');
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
    const coreStack = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-stack.ts'), 'utf8');
    const humanExport = readFileSync(join(repositoryRoot, 'apps/core/src/composition/export-composer.ts'), 'utf8');
    const lifecycleOracle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/core-stack-lifecycle.test.ts'), 'utf8');
    const exportOracle = readFileSync(join(repositoryRoot, 'apps/core/src/composition/export-composer.test.ts'), 'utf8');

    expect(lifecycle).not.toContain('waitForWriteAheadLogCheckpoint');
    expect(lifecycle.match(/drainWriteAheadLogCheckpoint/gu)).toHaveLength(1);
    expect(lifecycle).toContain('await input.databasePublication?.drainWriteAheadLogCheckpoint();');
    expect(lifecycle.indexOf('() => input.context.close()')).toBeLessThan(
      lifecycle.indexOf('await input.databasePublication?.drainWriteAheadLogCheckpoint();'),
    );
    expect(windowsLifecycle.match(/drainWriteAheadLogCheckpoint/gu)).toHaveLength(1);
    expect(windowsLifecycle).toContain('const stopWriters = async (): Promise<void> => {');
    expect(windowsLifecycle).toContain('await Promise.allSettled(unsettled.map((owner) => Promise.resolve().then(owner.retire)))');
    expect(windowsLifecycle).toContain('{ settled: false, retire: () => input.humanReadableExport.stop() }');
    expect(lifecycle).toContain('Promise.allSettled(operations.map(async (operation) => operation()))');
    expect(lifecycle).toContain('() => input.humanReadableExport.stop(),');
    expect(lifecycle).toContain('() => input.durableWorkRunner.stop(),');
    expect(lifecycle).toContain('await stopBackgroundWork();');
    expect(lifecycle.indexOf('await stopBackgroundWork();')).toBeLessThan(lifecycle.indexOf('() => input.context.close()'));
    expect(lifecycleOracle).toContain('waits for the baseline export even when another writer fails %s');
    expect(exportOracle).toContain('drains a real export before %s retires SQLite');
    expect(coreStack).toContain('humanReadableExport,\n    context,');
    expect(humanExport).toContain('async stop(): Promise<void> {');
    expect(humanExport).toContain('this.active?.controller.abort();');
    expect(humanExport).toContain('await completion;');
    expect(lifecycleOracle).toContain('holds Windows database retirement until the human-readable export writer drains');
    expect(exportOracle).toContain('stops and drains a fire-and-forget export after its first pagination turn');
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
    expect(runtimePolicy).toContain("if (platformKind === 'windows') return windowsCoreRuntimePlatformPolicy;");
    expect(runtimePolicy).toContain("if (platformKind === 'macos' || platformKind === 'darwin') return macOSCoreRuntimePlatformPolicy;");
    expect(runtimePolicy).toContain('return baselineCoreRuntimePlatformPolicy;');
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

  it('keeps explicit E2E browser profiles under one acquisition-through-removal owner', () => {
    const profileOwner = readFileSync(join(repositoryRoot, 'tests/e2e/owned-browser-profile.ts'), 'utf8');
    const operations = readFileSync(join(repositoryRoot, 'tests/e2e/control-center-operations.spec.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'tests/e2e/process-lifecycle.spec.ts'), 'utf8');

    expect(profileOwner).toContain('await runE2EWithCleanup(label');
    expect(profileOwner).toContain('context = await operations.launch(profile);');
    expect(profileOwner).toContain('() => rmSync(profile');
    expect(operations).toContain('await withOwnedBrowserProfile(');
    expect(operations).toContain("'real Chrome 150% profile'");
    expect(operations).not.toContain("mkdtempSync(join(tmpdir(), 'sapilume-browser-zoom-')");
    expect(oracle).toContain("test('an owned browser profile is removed when launch rejects before returning a context'");
    expect(oracle).toContain("test('a context close rejection cannot skip exact profile removal or replace the body failure'");
  });

  it('keeps test loopback listeners under one error-aware acquisition and close owner', () => {
    const lifecycle = readFileSync(join(repositoryRoot, 'tests/e2e/process-message.ts'), 'utf8');
    const modelProfile = readFileSync(join(repositoryRoot, 'tests/e2e/f1-model-profile.spec.ts'), 'utf8');
    const cognitionLoop = readFileSync(join(repositoryRoot, 'tests/e2e/f1-cognition-loop.spec.ts'), 'utf8');
    const oracle = readFileSync(join(repositoryRoot, 'tests/e2e/process-lifecycle.spec.ts'), 'utf8');

    expect(lifecycle).toContain('export function listenOnLoopback(');
    expect(lifecycle).toContain('export function closeLoopbackServer(');
    for (const contract of [modelProfile, cognitionLoop]) {
      expect(contract).toContain('const port = await listenOnLoopback(this.server);');
      expect(contract).toContain('await closeLoopbackServer(server);');
      expect(contract).not.toContain("server.listen(0, '127.0.0.1')");
    }
    expect(oracle).toContain("test('a loopback listener acquisition failure settles while the owned listener remains closable'");
  });

  it('keeps explicit test SQLite handles registered before fixture work and cleans every resource', () => {
    const modelCredential = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/global-model-credential.test.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.test.ts'), 'utf8');
    const backupRoot = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root-backup-restore.test.ts'), 'utf8');
    const materializer = readFileSync(join(repositoryRoot, 'apps/core/src/composition/data-generation-materializer.test.ts'), 'utf8');

    expect(modelCredential).toContain("runAllCleanups('global model credential fixture cleanup failed'");
    expect(modelCredential).toContain('databases.push(database);');
    expect(root).toContain('trackDatabase(openDatabase(');
    expect(root).toContain("throw new AggregateError(failures, 'core lifecycle fixture cleanup failed')");
    expect(backupRoot).toContain("throw new AggregateError(failures, 'online backup/restore fixture cleanup failed')");
    expect(materializer).toContain("runAllCleanups('data generation materializer fixture cleanup failed'");
  });

  it('keeps direct test children bounded and registered with the existing process resource owner', () => {
    const backup = readFileSync(join(repositoryRoot, 'apps/core/src/adapters/sqlite/database-backup.test.ts'), 'utf8');
    const portableFormat = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-format.test.ts'), 'utf8');

    expect(backup.match(/resources\.trackChild\(/gu)).toHaveLength(2);
    expect(backup.match(/resources\.waitForChildClose\(/gu)).toHaveLength(2);
    expect(backup).not.toMatch(/withOwnedTestChild|waitForChildSettlement/u);
    expect(portableFormat).toContain('const VECTOR_CHILD_DEADLINE_MS = 10_000;');
    expect(portableFormat).toContain('const VECTOR_CHILD_OUTPUT_LIMIT_BYTES = 1024 * 1024;');
    expect(portableFormat).toContain('resources.trackChild(');
    expect(portableFormat).not.toMatch(/\bexecFile\b|\bpromisify\b/u);
  });

  it('keeps portable test writers registered at creation and coordinators stopped independently', () => {
    const support = readFileSync(join(repositoryRoot, 'apps/core/src/test-support/portable-archive-export-test-support.ts'), 'utf8');
    const tests = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-export.test.ts'), 'utf8');

    expect(support).toContain('coordinators.push(coordinator);');
    expect(support).toContain('writers.push(writer);');
    expect(support).toContain('await coordinator.stop();');
    expect(support).toContain('writer.discard();');
    expect(tests).not.toContain('new PortableArchiveExportCoordinator(');
    expect(tests).not.toContain('createOwnerOnlyRegularFileWriter(');
  });

  it('keeps deferred test latches releasable and every started operation settled in teardown', () => {
    const deferredCleanup = readFileSync(join(repositoryRoot, 'apps/core/src/composition/portable-archive-deferred-snapshot-cleanup.test.ts'), 'utf8');
    const rootBackup = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root-backup-restore.test.ts'), 'utf8');
    const writerDenominator = readFileSync(join(repositoryRoot, 'apps/core/src/composition/application-writer-denominator.test.ts'), 'utf8');

    expect(deferredCleanup).toContain('pendingSettlements.push({ resolve, settlement });');
    expect(deferredCleanup).toContain('for (const pending of pendingSettlements.splice(0).reverse())');
    expect(rootBackup).toContain('releaseProbe.resolve();');
    expect(rootBackup).toContain('await Promise.allSettled([reprobe, restore, queuedRead]');
    expect(writerDenominator).toContain('const settlements = await Promise.allSettled(pending);');
    expect(writerDenominator).toContain('httpRelease.resolve();');
    expect(writerDenominator).toContain('exclusiveRelease?.resolve();');
  });
});
