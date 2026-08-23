import { describe, expect, it } from 'vitest';
import {
  ADD_GENERIC_PASSWORD_EXPECT_SCRIPT,
  MacosSecureCredentialStore,
  SecureCredentialVerificationFailed,
  type SecurityCommand,
  SecurityCommandFailed,
  type SecurityCommandRunner,
} from './macos-platform.js';

describe('macOS SecureCredentialStore adapter', () => {
  it('places a dedicated Keychain before the final prompt-only -w flag', () => {
    expect(ADD_GENERIC_PASSWORD_EXPECT_SCRIPT).toContain('spawn /usr/bin/security add-generic-password -s $service -a $account $keychain -w');
    expect(ADD_GENERIC_PASSWORD_EXPECT_SCRIPT).not.toContain('spawn /usr/bin/security add-generic-password -s $service -a $account -w $keychain');
  });

  it('passes a Keychain secret as a prompt pair and never through argv', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        // The round-trip read after create returns the stored value.
        return Promise.resolve({
          stdout: command.args[0] === 'find-generic-password' ? 'top-secret' : '',
        });
      },
    };
    const store = new MacosSecureCredentialStore(runner);

    await store.create('com.sapilume.bootstrap', 'installation-1', 'top-secret');

    expect(commands).toEqual([
      {
        args: ['add-generic-password', '-s', 'com.sapilume.bootstrap', '-a', 'installation-1', '-w'],
        // The platform runner supplies the CLI prompt pair: both values.
        stdin: 'top-secret\ntop-secret\n',
      },
      {
        args: ['find-generic-password', '-s', 'com.sapilume.bootstrap', '-a', 'installation-1', '-w'],
      },
    ]);
    for (const command of commands) {
      expect(command.args).not.toContain('top-secret');
    }
  });

  it('fails create when the round-trip read cannot prove the secret landed', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      // The CLI accepts the write but stores an empty value (single-line stdin bug class).
      run: (command) => {
        commands.push(command);
        return Promise.resolve({ stdout: '' });
      },
    };
    await expect(new MacosSecureCredentialStore(runner).create('service', 'account', 'top-secret')).rejects.toBeInstanceOf(SecureCredentialVerificationFailed);
    expect(commands.map((command) => command.args[0])).toEqual(['add-generic-password', 'find-generic-password', 'delete-generic-password']);
  });

  it('preserves both verification and cleanup failures when a bad item cannot be removed', async () => {
    const commands: SecurityCommand[] = [];
    const cleanupFailure = new SecurityCommandFailed(1, 'delete denied');
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        if (command.args[0] === 'delete-generic-password') {
          return Promise.reject(cleanupFailure);
        }
        return Promise.resolve({ stdout: '' });
      },
    };

    const result = new MacosSecureCredentialStore(runner).create('service', 'account', 'top-secret');
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await expect(result).rejects.toMatchObject({
      errors: [expect.any(SecureCredentialVerificationFailed), cleanupFailure],
    });
    expect(commands.map((command) => command.args[0])).toEqual(['add-generic-password', 'find-generic-password', 'delete-generic-password']);
  });

  it('rejects secrets with line breaks before anything is stored', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        return Promise.resolve({ stdout: '' });
      },
    };
    await expect(new MacosSecureCredentialStore(runner).create('service', 'account', 'line\nbreak')).rejects.toThrow(SecurityCommandFailed);
    expect(commands).toEqual([]);
  });

  it('maps the native atomic duplicate result to create-only semantics', async () => {
    const runner: SecurityCommandRunner = {
      run: () => Promise.reject(new SecurityCommandFailed(45, 'The specified item already exists in the keychain.')),
    };

    await expect(new MacosSecureCredentialStore(runner).create('service', 'account', 'secret')).rejects.toMatchObject({
      code: 'SECURE_CREDENTIAL_ALREADY_EXISTS',
    });
  });

  it('maps native missing-item results for read and idempotent delete', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        return Promise.reject(new SecurityCommandFailed(44, 'The specified item could not be found in the keychain.'));
      },
    };
    const store = new MacosSecureCredentialStore(runner);

    await expect(store.read('service', 'account')).resolves.toBeNull();
    await expect(store.delete('service', 'account')).resolves.toBeUndefined();
    expect(commands.map((command) => command.args[0])).toEqual(['find-generic-password', 'delete-generic-password']);
  });

  it('does not turn an existing empty or whitespace-bearing credential into not-found', async () => {
    const outputs = ['\n', '  damaged value  \n'];
    const runner: SecurityCommandRunner = {
      run: () => Promise.resolve({ stdout: outputs.shift() as string }),
    };
    const store = new MacosSecureCredentialStore(runner);

    await expect(store.read('service', 'empty')).resolves.toBe('');
    await expect(store.read('service', 'spaced')).resolves.toBe('  damaged value  ');
  });
});
