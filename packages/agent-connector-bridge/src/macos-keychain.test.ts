import { describe, expect, it } from 'vitest';
import { MacosKeychain, type MacosKeychainNative, MacosKeychainUnavailable } from './macos-keychain.js';

describe('MacosKeychain native owner', () => {
  it('keeps create, read and delete on one explicit native Keychain target', () => {
    const calls: unknown[][] = [];
    const native: MacosKeychainNative = {
      hasMacosCredential: (...values) => {
        calls.push(['has', ...values]);
        return true;
      },
      macosCredentialAccessIsCurrent: (...values) => {
        calls.push(['access-current', ...values]);
        return false;
      },
      repairMacosCredentialAccess: (...values) => calls.push(['repair-access', ...values]),
      createMacosCredential: (...values) => calls.push(['create', ...values]),
      readMacosCredential: (...values) => {
        calls.push(['read', ...values]);
        return 'secret';
      },
      deleteMacosCredential: (...values) => calls.push(['delete', ...values]),
    };
    const keychain = new MacosKeychain('/tmp/isolated.keychain-db', native, 'darwin', ['/opt/sapilume/runtime/bin/node']);

    keychain.create('service', 'account', 'secret');
    expect(keychain.has('service', 'account')).toBe(true);
    expect(keychain.accessIsCurrent('service', 'account')).toBe(false);
    keychain.repairAccess('service', 'account');
    expect(keychain.read('service', 'account')).toBe('secret');
    keychain.delete('service', 'account');

    expect(calls).toEqual([
      ['create', 'service', 'account', 'secret', '/tmp/isolated.keychain-db', ['/opt/sapilume/runtime/bin/node']],
      ['has', 'service', 'account', '/tmp/isolated.keychain-db'],
      ['access-current', 'service', 'account', '/tmp/isolated.keychain-db', ['/opt/sapilume/runtime/bin/node']],
      ['repair-access', 'service', 'account', '/tmp/isolated.keychain-db', ['/opt/sapilume/runtime/bin/node']],
      ['read', 'service', 'account', '/tmp/isolated.keychain-db'],
      ['delete', 'service', 'account', '/tmp/isolated.keychain-db'],
    ]);
  });

  it('uses an empty native target only for the current default Keychain', () => {
    const calls: unknown[][] = [];
    const native: MacosKeychainNative = {
      hasMacosCredential: () => false,
      macosCredentialAccessIsCurrent: () => false,
      repairMacosCredentialAccess: () => undefined,
      createMacosCredential: (...values) => calls.push(values),
      readMacosCredential: () => null,
      deleteMacosCredential: () => undefined,
    };

    new MacosKeychain(null, native, 'darwin').create('service', 'account', 'secret');
    expect(calls).toEqual([['service', 'account', 'secret', '', [process.execPath]]]);
  });

  it('does not make the native owner available through another platform', () => {
    const native: MacosKeychainNative = {
      hasMacosCredential: () => false,
      macosCredentialAccessIsCurrent: () => false,
      repairMacosCredentialAccess: () => undefined,
      createMacosCredential: () => undefined,
      readMacosCredential: () => null,
      deleteMacosCredential: () => undefined,
    };

    expect(() => new MacosKeychain(null, native, 'linux').read('service', 'account')).toThrow(MacosKeychainUnavailable);
  });
});
