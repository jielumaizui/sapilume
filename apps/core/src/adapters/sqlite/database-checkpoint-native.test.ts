import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { databaseCheckpointEntrypoint } from '../../composition/paths.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { databaseChildControlFrame } from './database-child-process-contract.js';
import { databaseChildEnvironment, spawnDatabaseChild } from './database-child-process-supervisor.js';
import { databaseSourceIdentity } from './database-source-identity.js';

it.runIf(process.platform === 'darwin')('refuses a missing native executable without starting a Node checkpoint', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-native-checkpoint-missing-'));
  try {
    const path = join(directory, 'source.db');
    writeFileSync(path, 'not opened');
    await expect(
      spawnDatabaseChild({
        owner: 'CHECKPOINT',
        entrypoint: join(directory, 'absent-native'),
        sourcePath: path,
        arguments: ['0', 'PASSIVE'],
        timeoutMs: 1_000,
        onMessage: () => undefined,
        onClose: () => undefined,
      }),
    ).rejects.toThrow('ENOENT');
    expect(readFileSync(path, 'utf8')).toBe('not opened');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'darwin').each(['identity-replaced', 'invalid-start', 'disconnect-before-start'] as const)(
  'native checkpoint rejects %s before opening the database',
  { timeout: 10_000 },
  async (scenario) => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-native-checkpoint-admission-'));
    const resources = new TestProcessResourceOwner();
    try {
      const path = join(directory, 'source.db');
      writeFileSync(path, 'original');
      const identity = databaseSourceIdentity(path);
      const child = resources.trackChild(
        spawn(databaseCheckpointEntrypoint, [identity.path, `${identity.dev}`, `${identity.ino}`, '0', 'PASSIVE'], {
          env: databaseChildEnvironment(),
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        }),
      );
      const closed = once(child, scenario === 'disconnect-before-start' ? 'exit' : 'close');
      const [ready] = await once(child, 'message');
      expect(ready).toEqual(databaseChildControlFrame('CHECKPOINT', 'READY'));
      if (scenario === 'identity-replaced') {
        renameSync(path, join(directory, 'original.db'));
        writeFileSync(path, 'replacement');
        child.send(databaseChildControlFrame('CHECKPOINT', 'START'));
      } else if (scenario === 'invalid-start') {
        child.send(databaseChildControlFrame('BACKUP', 'START'));
      } else child.disconnect();
      const [code, signal] = await closed;
      expect(signal).toBeNull();
      expect(code).not.toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(scenario === 'identity-replaced' ? 'replacement' : 'original');
    } finally {
      await resources.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === 'darwin')('bounds an orphaned native checkpoint while SQLite is blocked by a writer', { timeout: 12_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-native-checkpoint-orphan-'));
  const database = new Database(join(directory, 'source.db'));
  const resources = new TestProcessResourceOwner();
  try {
    database.pragma('journal_mode = WAL');
    database.pragma('wal_autocheckpoint = 0');
    database.exec('CREATE TABLE payload (id INTEGER); INSERT INTO payload VALUES (42); BEGIN IMMEDIATE; INSERT INTO payload VALUES (43)');
    const identity = databaseSourceIdentity(database.name);
    const child = resources.trackChild(
      spawn(databaseCheckpointEntrypoint, [identity.path, `${identity.dev}`, `${identity.ino}`, '30000', 'TRUNCATE'], {
        env: databaseChildEnvironment(),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      }),
    );
    // Explicit parent disconnect on the pinned Node does not emit close.
    // Require exit plus OS absence here; production supervisor still awaits close.
    const closed = once(child, 'exit');
    const [ready] = await once(child, 'message');
    expect(ready).toEqual(databaseChildControlFrame('CHECKPOINT', 'READY'));
    child.send(databaseChildControlFrame('CHECKPOINT', 'START'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(child.exitCode).toBeNull();
    const started = performance.now();
    child.disconnect();
    const [code, signal] = await closed;
    expect(code).toBe(70);
    expect(() => process.kill(child.pid!, 0)).toThrow();
    expect(signal).toBeNull();
    expect(performance.now() - started).toBeLessThan(7_000);
    database.exec('ROLLBACK');
    expect(database.prepare('SELECT id FROM payload').all()).toEqual([{ id: 42 }]);
    expect(database.pragma('integrity_check', { simple: true })).toBe('ok');
  } finally {
    await resources.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
