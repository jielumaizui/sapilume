import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  assertWindowsDatabaseSourceIdentityUnchanged,
  spawnWindowsDatabaseChild,
  windowsDatabaseChildEnvironment,
  windowsDatabaseSourceIdentity,
} from './database-child-process-supervisor.js';

const directories: string[] = [];

class FakeDatabaseChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);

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
    windowsDatabaseChildEnvironment({
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Tmp',
      NODE_OPTIONS: '--require attacker.js',
      PATH: 'C:\\attacker',
    }),
  ).toEqual({ SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', TEMP: 'C:\\Temp', TMP: 'C:\\Tmp' });
});

it.runIf(process.platform === 'win32')('spawns one non-detached child with exact source identity and sanitized options', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-child-owner-'));
  directories.push(directory);
  const sourcePath = join(directory, 'source.db');
  writeFileSync(sourcePath, 'source');
  const identity = windowsDatabaseSourceIdentity(sourcePath);
  const child = new FakeDatabaseChild();
  const spawnProcess = vi.fn(() => child as unknown as ChildProcess) as unknown as typeof spawn;

  const observed = spawnWindowsDatabaseChild({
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
    expect(executable).toBe(process.execPath);
    expect(argumentsList).toEqual(['checkpoint-entry.js', realpathSync.native(sourcePath), identity.dev.toString(), identity.ino.toString(), '100', 'PASSIVE']);
    expect(options).toMatchObject({
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
      detached: false,
    });
    expect(Object.keys(options!.env!).sort()).toEqual(Object.keys(windowsDatabaseChildEnvironment()).sort());
    expect(options!.env).not.toHaveProperty('NODE_OPTIONS');

    child.close(0);
    await expect(observed).resolves.toBe('settled');
  } finally {
    if (child.exitCode === null) child.close(0);
    await Promise.allSettled([observed]);
  }
});

it('normalizes missing and non-file sources to the stable identity failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-child-source-'));
  directories.push(directory);
  expect(() => windowsDatabaseSourceIdentity(join(directory, 'missing.db'))).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  expect(() => windowsDatabaseSourceIdentity(directory)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
});

it.runIf(process.platform === 'win32')('rejects a same-path source replacement against the captured child identity', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-database-child-replacement-'));
  directories.push(directory);
  const sourcePath = join(directory, 'source.db');
  writeFileSync(sourcePath, 'source');
  const identity = windowsDatabaseSourceIdentity(sourcePath);
  renameSync(sourcePath, join(directory, 'original.db'));
  writeFileSync(sourcePath, 'replacement');

  expect(() => assertWindowsDatabaseSourceIdentityUnchanged(identity)).toThrow('SQLITE_CHILD_SOURCE_IDENTITY_CHANGED');
});
