import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { corePackageDir, databaseCheckpointEntrypoint } from '../../composition/paths.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { observeDatabaseCheckpointProcess } from './database-checkpoint-process.js';
import { databaseChildEnvironment, databaseChildInvocation } from './database-child-process-supervisor.js';
import { databaseSourceIdentity } from './database-source-identity.js';

it.runIf(process.platform === 'darwin' || process.platform === 'win32').each([
  ['compiled entry', databaseCheckpointEntrypoint],
  [
    'bundled entry',
    join(corePackageDir, 'dist', 'development-executable', 'core', process.platform === 'darwin' ? 'database-checkpoint' : 'database-checkpoint-entry.js'),
  ],
])('checkpoints through the %s without loading the parent native process identity library', { timeout: 15_000 }, async (_label, entrypoint) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-checkpoint-dependencies-'));
  const database = new Database(join(directory, 'source.db'));
  const resources = new TestProcessResourceOwner();
  try {
    database.pragma('journal_mode = WAL');
    database.pragma('wal_autocheckpoint = 0');
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY); INSERT INTO payload VALUES (42)');
    const identity = databaseSourceIdentity(database.name);
    const preload = join(directory, 'reject-parent-native.mjs');
    writeFileSync(
      preload,
      [
        'const original = process.dlopen; process.dlopen = function(module, filename, ...args) { ',
        "if (/secure_files\\.node$/u.test(String(filename))) throw new Error('UNEXPECTED_PARENT_NATIVE_LIBRARY'); ",
        'return Reflect.apply(original, this, [module, filename, ...args]); };\n',
      ].join(''),
    );
    const invocation = databaseChildInvocation('CHECKPOINT', entrypoint, [identity.path, identity.dev.toString(), identity.ino.toString(), '0', 'PASSIVE']);
    if (process.platform === 'win32') invocation.arguments.unshift('--import', pathToFileURL(preload).href);
    const child = resources.trackChild(
      spawn(invocation.command, invocation.arguments, { env: databaseChildEnvironment(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true }),
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_096);
    });
    const result = await observeDatabaseCheckpointProcess(child, 'PASSIVE', 5_000).catch((cause: unknown) => {
      throw new Error(`checkpoint child failed: ${stderr}`, { cause });
    });
    expect(stderr).toBe('');
    expect(result.busy).toBe(0);
    expect(result.log).toBeGreaterThan(0);
    expect(result.checkpointed).toBe(result.log);
    expect(database.prepare('SELECT id FROM payload').get()).toEqual({ id: 42 });
  } finally {
    // Never retire the fixture while a child may still have it open.
    await resources.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
