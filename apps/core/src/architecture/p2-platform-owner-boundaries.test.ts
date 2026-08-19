import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');

function productionFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return (entry.name.endsWith('.ts') || entry.name.endsWith('.cc')) &&
      !/\.(?:test|integration)\.ts$/u.test(entry.name) ? [path] : [];
  });
}

const platformSources = [
  ...productionFiles(join(repositoryRoot, 'apps')),
  ...productionFiles(join(repositoryRoot, 'packages')),
];

describe('P2-06 platform-service ownership boundary', () => {
  it('keeps macOS launchctl and the default service location in one shared native owner', () => {
    const launchctlOwners = platformSources
      .filter((path) => /execFile\(\s*['"]launchctl['"]/u.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repositoryRoot, path));
    const locationOwners = platformSources
      .filter((path) => /Library', 'LaunchAgents'/u.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repositoryRoot, path));

    expect(launchctlOwners).toEqual([
      'packages/agent-connector-bridge/src/macos-core-service.ts',
    ]);
    expect(locationOwners).toEqual([
      'packages/agent-connector-bridge/src/macos-core-service.ts',
    ]);
    expect(existsSync(join(repositoryRoot, 'apps/core/src/platform/macos-launcher.ts'))).toBe(false);
  });

  it('keeps generic composition and bridge clients on the explicit service port', () => {
    const main = readFileSync(join(repositoryRoot, 'apps/core/src/main.ts'), 'utf8');
    const root = readFileSync(join(repositoryRoot, 'apps/core/src/composition/root.ts'), 'utf8');
    const client = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'),
      'utf8',
    );

    expect(main).toContain('requireInstallLifecyclePlatform');
    expect(main).not.toMatch(/MacosPlatformAdapter|MacosCoreLauncher|ProcessLaunchctlRunner/u);
    expect(root).toContain('createDefaultPlatformAdapter');
    expect(root).not.toContain('MacosPlatformAdapter');
    expect(client).toContain("from './macos-core-service.js';");
    expect(client).not.toMatch(/runLaunchctl|kickstartViaLaunchAgent|defaultLaunchAgentPlistPath/u);
  });

  it('keeps Windows credentials and Task Scheduler inside the shared native owner', () => {
    const bridgeClient = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/src/core-client.ts'),
      'utf8',
    );
    const windowsPlatform = readFileSync(
      join(repositoryRoot, 'apps/core/src/platform/windows-platform.ts'),
      'utf8',
    );
    const windowsService = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/src/windows-core-service.ts'),
      'utf8',
    );
    const installer = readFileSync(
      join(repositoryRoot, 'apps/core/src/composition/installer.ts'),
      'utf8',
    );
    const windowsNative = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/native/secure_files.cc'),
      'utf8',
    );
    const windowsNativeOwners = platformSources
      .filter((path) => /Cred(Read|Write|Delete)W|ITaskService|taskschd\.h/u.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repositoryRoot, path));

    expect(bridgeClient).not.toContain('powershell.exe');
    expect(bridgeClient).not.toContain('WINDOWS_CREDENTIAL_READ_SCRIPT');
    expect(windowsPlatform).not.toMatch(/powershell|schtasks|cmd\.exe/iu);
    expect(windowsService).not.toContain('schtasks');
    expect(windowsService).toContain("createHash('sha256')");
    expect(windowsNativeOwners).toEqual([
      'packages/agent-connector-bridge/native/secure_files.cc',
    ]);
    expect(bridgeClient).toContain('withWindowsCoreStart');
    expect(bridgeClient).not.toMatch(/process\.platform === 'win32'\s*\?\s*operation\(\)/u);
    expect(windowsService).toContain('runtime.parentPid === taskEnginePid');
    expect(installer).toContain('this.ports.launcher.ownsRuntime(runtime)');
    expect(windowsService).toContain('replaceWindowsCoreTaskIfExact');
    expect(windowsService).toContain('await this.restartTask(task)');
    expect(windowsNative).toContain('TASK_CREATE : TASK_CREATE_OR_UPDATE');
    expect(windowsNative).toContain('Sapilume.CoreTask.Mutation');
    expect(windowsNative).toContain('Sapilume.CredentialManager.Mutation');
    expect(windowsNative).toContain('put_MultipleInstances(TASK_INSTANCES_IGNORE_NEW)');
    expect(windowsNative).toContain('put_ExecutionTimeLimit(execution_time_limit.get())');
    expect(windowsNative).toContain('trigger.get()->put_ExecutionTimeLimit(trigger_time_limit.get())');
    expect(windowsNative).toContain('put_DisallowStartIfOnBatteries(VARIANT_FALSE)');
    expect(windowsNative).toContain('put_StopIfGoingOnBatteries(VARIANT_FALSE)');
  });

  it('keeps the exact Windows owner-only DACL inside the shared native owner', () => {
    const filesystemDiscipline = readFileSync(
      join(repositoryRoot, 'apps/core/src/composition/fs-target-discipline.ts'),
      'utf8',
    );
    const bridgeSafeFiles = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/src/safe-files.ts'),
      'utf8',
    );
    const windowsNative = readFileSync(
      join(repositoryRoot, 'packages/agent-connector-bridge/native/secure_files.cc'),
      'utf8',
    );
    const daclOwners = platformSources
      .filter((path) => /(?:Get|Set)SecurityInfo\(|AddAccessAllowedAceEx\(/u.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repositoryRoot, path));

    expect(daclOwners).toEqual(['packages/agent-connector-bridge/native/secure_files.cc']);
    expect(bridgeSafeFiles).toContain('sealWindowsOwnerOnlyPath');
    expect(bridgeSafeFiles).toContain('assertWindowsOwnerOnlyPath');
    expect(filesystemDiscipline).toContain("from '@sapilume/agent-connector-bridge/secure-native-files'");
    expect(filesystemDiscipline).toContain('ensureOwnerOnlyScratchDirectory');
    expect(filesystemDiscipline).toContain('createOwnerOnlyScratchDirectory');
    expect(filesystemDiscipline).toContain('createOwnerOnlyScratchRegularFile');
    expect(filesystemDiscipline).toContain('stabilizeOwnerOnlyScratchRegularFile');
    expect(filesystemDiscipline).toContain('describeOwnerOnlyScratchDirectory');
    expect(filesystemDiscipline).toContain('ownerOnlyScratchDirectoryEntries');
    expect(filesystemDiscipline).toContain('removeOwnerOnlyScratchDirectory');
    expect(filesystemDiscipline).not.toContain("from '@sapilume/agent-connector-bridge/safe-files'");
    expect(windowsNative).toContain('verify_windows_scratch_directory_dacl');
    expect(windowsNative).toContain('verify_windows_inherited_scratch_file_dacl');
    expect(windowsNative).toContain('seal_windows_scratch_directory_dacl');
  });
});
