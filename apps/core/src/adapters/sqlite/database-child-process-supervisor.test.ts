import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { databaseChildEnvironment, databaseChildInvocation, spawnDatabaseChild } from './database-child-process-supervisor.js';
import { assertDatabaseSourceIdentityUnchanged, databaseSourceIdentity } from './database-source-identity.js';

const directories: string[] = [];

class FakeDatabaseChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);
  connected = true;
  readonly send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
    callback(null);
    return true;
  });

  ready(): void {
    this.emit('message', { schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'CHECKPOINT', type: 'READY' });
  }

  close(code: number): void {
    this.exitCode = code;
    this.emit('close', code, null);
  }
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'database child fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

it('builds the database child environment from the exact allowlist without NODE_OPTIONS', () => {
  expect(
    databaseChildEnvironment({
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Tmp',
      NODE_OPTIONS: '--require attacker.js',
      PATH: 'C:\\attacker',
    }),
  ).toEqual({ SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', TEMP: 'C:\\Temp', TMP: 'C:\\Tmp' });
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'spawns one non-detached child with exact source identity and sanitized options',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-child-owner-'));
    directories.push(directory);
    const sourcePath = join(directory, 'source.db');
    writeFileSync(sourcePath, 'source');
    const identity = databaseSourceIdentity(sourcePath);
    const child = new FakeDatabaseChild();
    const spawnProcess = vi.fn(() => child as unknown as ChildProcess) as unknown as typeof spawn;

    const observed = spawnDatabaseChild({
      owner: 'CHECKPOINT',
      entrypoint: 'checkpoint-entry.js',
      sourcePath,
      arguments: ['100', 'PASSIVE'],
      timeoutMs: 1_000,
      onMessage: () => undefined,
      onClose: () => 'settled',
      spawnProcess,
    });

    try {
      expect(spawnProcess).toHaveBeenCalledOnce();
      const [executable, argumentsList, options] = vi.mocked(spawnProcess).mock.calls[0]!;
      expect(executable).toBe(process.platform === 'darwin' ? 'checkpoint-entry.js' : process.execPath);
      expect(argumentsList).toEqual([
        ...(process.platform === 'darwin' ? [] : ['checkpoint-entry.js']),
        realpathSync.native(sourcePath),
        identity.dev.toString(),
        identity.ino.toString(),
        '100',
        'PASSIVE',
      ]);
      expect(options).toMatchObject({
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
        detached: false,
      });
      expect(Object.keys(options!.env!).sort()).toEqual(Object.keys(databaseChildEnvironment()).sort());
      expect(options!.env).not.toHaveProperty('NODE_OPTIONS');

      child.ready();
      child.close(0);
      await expect(observed).resolves.toBe('settled');
    } finally {
      if (child.exitCode === null) child.close(0);
      await Promise.allSettled([observed]);
    }
  },
);

it('selects the native macOS checkpoint and the original Windows database children without fallback', () => {
  expect(databaseChildInvocation('CHECKPOINT', '/core/checkpoint', ['source'], 'darwin')).toEqual({ command: '/core/checkpoint', arguments: ['source'] });
  for (const owner of ['CHECKPOINT', 'BACKUP'] as const) {
    expect(databaseChildInvocation(owner, 'child.js', ['source'], 'win32')).toEqual({ command: process.execPath, arguments: ['child.js', 'source'] });
  }
});

it('normalizes missing and non-file sources to the stable identity failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-child-source-'));
  directories.push(directory);
  expect(() => databaseSourceIdentity(join(directory, 'missing.db'))).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  expect(() => databaseSourceIdentity(directory)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
});

it.runIf(process.platform === 'win32')('rejects a same-path source replacement against the captured child identity', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-child-replacement-'));
  directories.push(directory);
  const sourcePath = join(directory, 'source.db');
  writeFileSync(sourcePath, 'source');
  const identity = databaseSourceIdentity(sourcePath);
  renameSync(sourcePath, join(directory, 'original.db'));
  writeFileSync(sourcePath, 'replacement');

  expect(() => assertDatabaseSourceIdentityUnchanged(identity)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_CHANGED');
});
