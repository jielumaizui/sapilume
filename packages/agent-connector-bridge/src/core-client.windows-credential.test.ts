import { describe, expect, it } from 'vitest';
import {
  CoreClientError,
  defaultConnectorDataDir,
  readWindowsCredentialManagerCredential,
  windowsCredentialTargetName,
} from './core-client.js';

describe('Windows Credential Manager bridge reader', () => {
  it('uses the native platform data root instead of a macOS path on Windows', () => {
    expect(defaultConnectorDataDir({
      platform: 'win32',
      localAppData: 'C:\\Users\\Ada\\AppData\\Local',
    })).toBe('C:\\Users\\Ada\\AppData\\Local\\Sapilume');
    expect(defaultConnectorDataDir({ platform: 'win32', homeDir: 'C:\\Users\\Ada' }))
      .toBe('C:\\Users\\Ada\\AppData\\Local\\Sapilume');
    expect(defaultConnectorDataDir({ platform: 'darwin', homeDir: '/Users/ada' }))
      .toBe('/Users/ada/Library/Application Support/Sapilume');
  });

  it('uses a deterministic Generic Credential target and decodes the native blob only in memory', async () => {
    let target: string | null = null;
    const secret = 'test-secret-which-never-enters-argv';
    await expect(readWindowsCredentialManagerCredential('com.sapilume.connector.bootstrap', 'account-1', {
      run: async (input) => {
        target = input;
        return { stdout: Buffer.from(secret, 'utf8').toString('base64'), errorCode: null };
      },
    })).resolves.toBe(secret);
    expect(target).toBe(windowsCredentialTargetName('com.sapilume.connector.bootstrap', 'account-1'));
  });

  it('returns null only for the native not-found sentinel and keeps failures visible', async () => {
    await expect(readWindowsCredentialManagerCredential('service', 'account', {
      run: async () => ({ stdout: 'MISSING', errorCode: null }),
    })).resolves.toBeNull();
    await expect(readWindowsCredentialManagerCredential('service', 'account', {
      run: async () => ({ stdout: 'not-base64!', errorCode: null }),
    })).rejects.toBeInstanceOf(CoreClientError);
    await expect(readWindowsCredentialManagerCredential('service', 'account', {
      run: async () => { throw new Error('Credential Manager unavailable'); },
    })).rejects.toMatchObject({ code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE' });
  });
});
