import { describe, expect, it } from 'vitest';
import {
  MacosSecureCredentialStore,
  SecurityCommandFailed,
  type SecurityCommand,
  type SecurityCommandRunner,
} from './macos-platform.js';

describe('macOS SecureCredentialStore adapter', () => {
  it('writes a Keychain secret through stdin and never argv', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        return Promise.resolve({ stdout: '' });
      },
    };
    const store = new MacosSecureCredentialStore(runner);

    await store.create('com.sapilume.bootstrap', 'installation-1', 'top-secret');

    expect(commands).toEqual([{
      args: [
        'add-generic-password',
        '-s',
        'com.sapilume.bootstrap',
        '-a',
        'installation-1',
        '-w',
      ],
      stdin: 'top-secret\n',
    }]);
    for (const command of commands) {
      expect(command.args).not.toContain('top-secret');
    }
  });

  it('maps the native atomic duplicate result to create-only semantics', async () => {
    const runner: SecurityCommandRunner = {
      run: () =>
        Promise.reject(
          new SecurityCommandFailed(
            45,
            'The specified item already exists in the keychain.',
          ),
        ),
    };

    await expect(
      new MacosSecureCredentialStore(runner).create('service', 'account', 'secret'),
    ).rejects.toMatchObject({ code: 'SECURE_CREDENTIAL_ALREADY_EXISTS' });
  });

  it('maps native missing-item results for read and idempotent delete', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        return Promise.reject(
          new SecurityCommandFailed(
            44,
            'The specified item could not be found in the keychain.',
          ),
        );
      },
    };
    const store = new MacosSecureCredentialStore(runner);

    await expect(store.read('service', 'account')).resolves.toBeNull();
    await expect(store.delete('service', 'account')).resolves.toBeUndefined();
    expect(commands.map((command) => command.args[0])).toEqual([
      'find-generic-password',
      'delete-generic-password',
    ]);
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
