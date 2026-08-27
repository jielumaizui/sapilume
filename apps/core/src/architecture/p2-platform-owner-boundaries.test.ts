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
    expect(root).not.toContain('updateControlCenterPort');
  });

  it('keeps macOS launchctl and the default service location in one shared native owner', () => {
    const launchctlOwners = platformSources
      .filter((path) => /execFile\(\s*['"]launchctl['"]/u.test(readFileSync(path, 'utf8')))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();
    const locationOwners = platformSources
      .filter((path) => /Library', 'LaunchAgents'/u.test(readFileSync(path, 'utf8')))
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
    const windowsNative = productionFiles(join(repositoryRoot, 'packages/agent-connector-bridge/native'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    const windowsTaskContract = readFileSync(join(repositoryRoot, 'packages/agent-connector-bridge/native/secure_files_windows_task_internal.h'), 'utf8');
    const windowsNativeBoundaryFiles = platformSources
      .filter((path) => /Cred(Read|Write|Delete)W|ITaskService|taskschd\.h/u.test(readFileSync(path, 'utf8')))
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
    const windowsNative = productionFiles(join(repositoryRoot, 'packages/agent-connector-bridge/native'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    const daclOwners = platformSources
      .filter((path) => /(?:Get|Set)SecurityInfo\(|AddAccessAllowedAceEx\(/u.test(readFileSync(path, 'utf8')))
      .map((path) => toPosixPath(relative(repositoryRoot, path)))
      .sort();

    expect(daclOwners).toEqual([
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
    ]);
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
});
