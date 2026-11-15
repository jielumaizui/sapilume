import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { spawnDatabaseChild } from './database-child-process-supervisor.js';

it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'settles a native-blocked database child before releasing its write lock to the caller',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume native checkpoint timeout-'));
    const resources = new TestProcessResourceOwner();
    const sourcePath = join(directory, 'source.db');
    const database = new Database(sourcePath);
    let childClosed = false;
    let nativeWaitReached = false;
    let child: ChildProcess | undefined;
    try {
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE proof (value INTEGER NOT NULL)');
      const entrypoint = join(directory, 'blocked-checkpoint.cjs');
      const databaseModule = createRequire(import.meta.url).resolve('better-sqlite3');
      // Mac invokes its checkpoint entrypoint directly; this executable fixture
      // replaces itself with Node while retaining the same PID and IPC channel.
      const nodeShellLiteral = `'${process.execPath.replaceAll("'", "'\\''")}'`;
      const launcher = process.platform === 'darwin' ? `#!/bin/sh\n':' //; exec ${nodeShellLiteral} "$0" "$@"\n` : '';
      writeFileSync(
        entrypoint,
        `${launcher}const Database = require(${JSON.stringify(databaseModule)});
process.once('message', (message) => {
  if (JSON.stringify(message) !== JSON.stringify({ schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'CHECKPOINT', type: 'START' })) process.exit(2);
  const database = new Database(process.argv[2]);
  database.exec('BEGIN IMMEDIATE; INSERT INTO proof VALUES (1)');
  process.send({ type: 'NATIVE_WAIT' }, (error) => {
    if (error) process.exit(3);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    process.exit(4);
  });
});
process.send({ schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'CHECKPOINT', type: 'READY' });
`,
        { mode: 0o700 },
      );
      const spawnProcess = ((...args: Parameters<typeof spawn>) => {
        child = resources.trackChild(spawn(...args));
        child.once('close', () => {
          childClosed = true;
        });
        return child;
      }) as typeof spawn;
      await expect(
        spawnDatabaseChild({
          owner: 'CHECKPOINT',
          entrypoint,
          sourcePath,
          arguments: [],
          timeoutMs: 3_000,
          spawnProcess,
          onMessage: (message) => {
            expect(message).toEqual({ type: 'NATIVE_WAIT' });
            nativeWaitReached = true;
            database.pragma('busy_timeout = 0');
            expect(() => database.exec('BEGIN IMMEDIATE')).toThrow(/locked/u);
          },
          onClose: () => {
            throw new Error('native-blocked fixture unexpectedly completed');
          },
        }),
      ).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_TIMEOUT');
      expect(nativeWaitReached).toBe(true);
      expect(childClosed).toBe(true);
      expect(child?.signalCode).toBe('SIGKILL');
      database.exec('BEGIN IMMEDIATE; INSERT INTO proof VALUES (2); COMMIT');
      expect(database.prepare('SELECT value FROM proof').all()).toEqual([{ value: 2 }]);
      expect(database.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      await resources.close();
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
