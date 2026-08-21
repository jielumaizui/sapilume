import { describe, expect, it } from 'vitest';
import { defaultConnectorDataDir, readWindowsCredentialManagerCredential } from './core-client.js';
import { windowsCredentialTargetName } from './windows-desktop.js';

describe('Windows Credential Manager bridge reader', () => {
  it('uses the native platform data root instead of a macOS path on Windows', () => {
    expect(
      defaultConnectorDataDir({
        platform: 'win32',
        localAppData: 'C:\\Users\\Ada\\AppData\\Local',
      }),
    ).toBe('C:\\Users\\Ada\\AppData\\Local\\Sapilume\\control\\runtime');
    expect(defaultConnectorDataDir({ platform: 'win32', homeDir: 'C:\\Users\\Ada' })).toBe('C:\\Users\\Ada\\AppData\\Local\\Sapilume\\control\\runtime');
    expect(defaultConnectorDataDir({ platform: 'darwin', homeDir: '/Users/ada' })).toBe('/Users/ada/Library/Application Support/Sapilume/control/runtime');
  });

  it('uses the shared native Credential Manager owner rather than a shell reader', async () => {
    let received: readonly [string, string] | null = null;
    const secret = 'test-secret-which-never-enters-argv';
    await expect(
      readWindowsCredentialManagerCredential('com.sapilume.connector.bootstrap', 'account-1', {
        read: (service, account) => {
          received = [service, account];
          return secret;
        },
      }),
    ).resolves.toBe(secret);
    expect(received).toEqual(['com.sapilume.connector.bootstrap', 'account-1']);
    expect(windowsCredentialTargetName('com.sapilume.connector.bootstrap', 'account-1')).toBe('Sapilume/com.sapilume.connector.bootstrap/account-1');
  });

  it('returns null only from the native owner and keeps its failures visible', async () => {
    await expect(
      readWindowsCredentialManagerCredential('service', 'account', {
        read: () => null,
      }),
    ).resolves.toBeNull();
    await expect(
      readWindowsCredentialManagerCredential('service', 'account', {
        read: () => {
          throw new Error('Credential Manager unavailable');
        },
      }),
    ).rejects.toMatchObject({ code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE' });
  });
});
