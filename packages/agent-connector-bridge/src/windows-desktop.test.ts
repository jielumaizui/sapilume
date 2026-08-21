import { describe, expect, it } from 'vitest';
import { WindowsCredentialManager, WindowsDesktopUnavailable, windowsCredentialTargetName } from './windows-desktop.js';

describe('Windows desktop native boundary', () => {
  it('has one deterministic Credential Manager target formatter', () => {
    expect(windowsCredentialTargetName('service/name', 'account with space')).toBe('Sapilume/service%2Fname/account%20with%20space');
  });

  it('keeps create/read/delete in the same native credential owner', () => {
    const calls: string[][] = [];
    const native = {
      readWindowsCredential: (target: string) => {
        calls.push(['read', target]);
        return 'secret';
      },
      createWindowsCredential: (target: string, secret: string) => {
        calls.push(['create', target, secret]);
      },
      deleteWindowsCredential: (target: string) => {
        calls.push(['delete', target]);
      },
    };
    const credentials = new WindowsCredentialManager(native, 'win32');

    credentials.create('service', 'account', 'secret');
    expect(credentials.read('service', 'account')).toBe('secret');
    credentials.delete('service', 'account');

    expect(calls).toEqual([
      ['create', 'Sapilume/service/account', 'secret'],
      ['read', 'Sapilume/service/account'],
      ['delete', 'Sapilume/service/account'],
    ]);
  });

  it('does not make Credential Manager available through a non-Windows fallback', () => {
    const credentials = new WindowsCredentialManager(
      {
        readWindowsCredential: () => null,
        createWindowsCredential: () => undefined,
        deleteWindowsCredential: () => undefined,
      },
      'darwin',
    );
    expect(() => credentials.read('service', 'account')).toThrow(WindowsDesktopUnavailable);
  });
});
