import { describe, expect, it } from 'vitest';
import { secureNativeFiles } from './secure-native-files.js';
import { WindowsCredentialManager, WindowsDesktopUnavailable, windowsCredentialTargetName } from './windows-desktop.js';

describe('Windows desktop native boundary', () => {
  it.runIf(process.platform === 'win32')('rejects incorrect native argument counts in the owning subsystem', () => {
    const entries = [
      ['readWindowsCredential', 1, 'WINDOWS_CREDENTIAL_INVALID'],
      ['inspectWindowsCredential', 1, 'WINDOWS_CREDENTIAL_INVALID'],
      ['createWindowsCredential', 2, 'WINDOWS_CREDENTIAL_INVALID'],
      ['deleteWindowsCredential', 1, 'WINDOWS_CREDENTIAL_INVALID'],
      ['describeWindowsCoreTask', 1, 'WINDOWS_CORE_SERVICE_INVALID'],
      ['installWindowsCoreTask', 5, 'WINDOWS_CORE_SERVICE_INVALID'],
      ['replaceWindowsCoreTaskIfExact', 9, 'WINDOWS_CORE_SERVICE_INVALID'],
      ['runWindowsCoreTask', 5, 'WINDOWS_CORE_SERVICE_INVALID'],
      ['stopWindowsCoreTask', 5, 'WINDOWS_CORE_SERVICE_INVALID'],
      ['removeWindowsCoreTaskIfExact', 5, 'WINDOWS_CORE_SERVICE_INVALID'],
    ] as const;
    for (const [name, count, code] of entries) {
      for (const actualCount of [count - 1, count + 1]) {
        expect(() => Reflect.apply(secureNativeFiles[name], undefined, Array<string>(actualCount).fill(''))).toThrow(code);
      }
    }
  });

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
      inspectWindowsCredential: (target: string) => {
        calls.push(['inspect', target]);
        return true;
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
    expect(credentials.inspect('service', 'account')).toBe(true);
    expect(credentials.read('service', 'account')).toBe('secret');
    credentials.delete('service', 'account');

    expect(calls).toEqual([
      ['create', 'Sapilume/service/account', 'secret'],
      ['inspect', 'Sapilume/service/account'],
      ['read', 'Sapilume/service/account'],
      ['delete', 'Sapilume/service/account'],
    ]);
  });

  it('does not make Credential Manager available through a non-Windows fallback', () => {
    const credentials = new WindowsCredentialManager(
      {
        readWindowsCredential: () => null,
        inspectWindowsCredential: () => false,
        createWindowsCredential: () => undefined,
        deleteWindowsCredential: () => undefined,
      },
      'darwin',
    );
    expect(() => credentials.read('service', 'account')).toThrow(WindowsDesktopUnavailable);
  });
});
