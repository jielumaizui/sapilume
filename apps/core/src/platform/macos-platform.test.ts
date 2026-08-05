import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MacosSecureCredentialStore,
  SecureCredentialVerificationFailed,
  SecurityCommandFailed,
  type SecurityCommand,
  type SecurityCommandRunner,
} from './macos-platform.js';

describe('macOS SecureCredentialStore adapter', () => {
  it('writes a Keychain secret through stdin (prompt pair) and never argv', async () => {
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
        args: [
          'add-generic-password',
          '-s',
          'com.sapilume.bootstrap',
          '-a',
          'installation-1',
          '-w',
        ],
        // The CLI prompts "password data" + "retype password": both lines.
        stdin: 'top-secret\ntop-secret\n',
      },
      {
        args: [
          'find-generic-password',
          '-s',
          'com.sapilume.bootstrap',
          '-a',
          'installation-1',
          '-w',
        ],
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
    await expect(
      new MacosSecureCredentialStore(runner).create('service', 'account', 'top-secret'),
    ).rejects.toBeInstanceOf(SecureCredentialVerificationFailed);
    expect(commands.map((command) => command.args[0])).toEqual([
      'add-generic-password',
      'find-generic-password',
      'delete-generic-password',
    ]);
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

    const result = new MacosSecureCredentialStore(runner).create(
      'service',
      'account',
      'top-secret',
    );
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await expect(result).rejects.toMatchObject({
      errors: [expect.any(SecureCredentialVerificationFailed), cleanupFailure],
    });
    expect(commands.map((command) => command.args[0])).toEqual([
      'add-generic-password',
      'find-generic-password',
      'delete-generic-password',
    ]);
  });

  it('rejects secrets with line breaks before anything is stored', async () => {
    const commands: SecurityCommand[] = [];
    const runner: SecurityCommandRunner = {
      run: (command) => {
        commands.push(command);
        return Promise.resolve({ stdout: '' });
      },
    };
    await expect(
      new MacosSecureCredentialStore(runner).create('service', 'account', 'line\nbreak'),
    ).rejects.toThrow(SecurityCommandFailed);
    expect(commands).toEqual([]);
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

// The real `security` CLI: the only test level that sees the interactive
// prompt behavior of add-generic-password. Creates and deletes one uniquely
// named entry; nothing else in the login keychain is touched.
describe.skipIf(process.platform !== 'darwin')('macOS SecureCredentialStore (real Keychain)', () => {
  it('creates, reads back and deletes a real credential', async () => {
    const service = `com.sapilume.test.${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const secret = `roundtrip-${Date.now()}-${'x'.repeat(24)}`;
    const store = new MacosSecureCredentialStore();
    try {
      await store.create(service, 'acceptance', secret);
      await expect(store.read(service, 'acceptance')).resolves.toBe(secret);
      await expect(store.create(service, 'acceptance', secret)).rejects.toMatchObject({
        code: 'SECURE_CREDENTIAL_ALREADY_EXISTS',
      });
    } finally {
      await store.delete(service, 'acceptance');
    }
    await expect(store.read(service, 'acceptance')).resolves.toBeNull();
  });
});
