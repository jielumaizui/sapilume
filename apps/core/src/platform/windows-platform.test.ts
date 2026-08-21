import { describe, expect, it } from 'vitest';
import { WindowsCredentialManager } from '@sapilume/agent-connector-bridge/windows-desktop';
import { WindowsCoreService } from '@sapilume/agent-connector-bridge/windows-core-service';
import { createDefaultPlatformAdapter } from './default-platform.js';
import { WindowsPlatformAdapter } from './windows-platform.js';

describe('Windows platform adapter', () => {
  it('is selected as the default Windows platform owner', () => {
    expect(createDefaultPlatformAdapter('win32')).toBeInstanceOf(WindowsPlatformAdapter);
  });

  it('owns the native per-user layout, credentials, and Core task composition', async () => {
    const credentialTargets: string[] = [];
    const credentials = new WindowsCredentialManager(
      {
        readWindowsCredential: (target) => {
          credentialTargets.push(`read:${target}`);
          return 'secret';
        },
        createWindowsCredential: (target) => credentialTargets.push(`create:${target}`),
        deleteWindowsCredential: (target) => credentialTargets.push(`delete:${target}`),
      },
      'win32',
    );
    const taskNative = {
      describeWindowsCoreTask: () => null,
      installWindowsCoreTask: () => undefined,
      replaceWindowsCoreTaskIfExact: () => undefined,
      runWindowsCoreTask: () => undefined,
      stopWindowsCoreTask: () => undefined,
      removeWindowsCoreTaskIfExact: () => undefined,
    };
    const platform = new WindowsPlatformAdapter('win32', credentials, taskNative);
    const layout = platform.resolveInstallLayout(
      {
        USERPROFILE: 'C:\\Users\\Ada',
        LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
        CODEX_HOME: 'C:\\Users\\Ada\\.codex',
        CLAUDE_CONFIG_DIR: 'C:\\Users\\Ada\\.claude',
        OPENCODE_CONFIG_DIR: 'C:\\Users\\Ada\\.config\\opencode',
        HERMES_HOME: 'C:\\Users\\Ada\\.hermes',
        OPENCLAW_STATE_DIR: 'C:\\Users\\Ada\\.openclaw',
        OPENCLAW_CONFIG_PATH: 'C:\\Users\\Ada\\.openclaw\\openclaw.json',
      },
      'C:\\Users\\Ada\\AppData\\Local\\Sapilume',
    );

    expect(layout).toMatchObject({
      homeDir: 'C:\\Users\\Ada',
      dataDir: 'C:\\Users\\Ada\\AppData\\Local\\Sapilume',
      coreServiceId: 'Sapilume.Core',
      coreServiceDefinitionPath: '\\Sapilume.Core',
    });
    expect(platform.createCoreLauncher(layout)).toBeInstanceOf(WindowsCoreService);

    await platform.credentials.create('service', 'account', 'secret');
    await expect(platform.credentials.read('service', 'account')).resolves.toBe('secret');
    await platform.credentials.delete('service', 'account');
    expect(credentialTargets).toEqual(['create:Sapilume/service/account', 'read:Sapilume/service/account', 'delete:Sapilume/service/account']);
  });
});
