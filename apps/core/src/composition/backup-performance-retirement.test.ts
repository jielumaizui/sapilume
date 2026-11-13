import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { TestProcessResourceOwner } from '../test-support/test-process-resource-owner.js';
import { defaultMigrationsDir } from './paths.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === 'win32').each([
  { fault: 'checkpoint-stage-live', live: true, closes: 1, currentCloseFails: false },
  { fault: 'close-stage-live', live: true, closes: 2, currentCloseFails: false },
  { fault: 'close-stage-retires', live: false, closes: 2, currentCloseFails: false },
  { fault: 'close-after-retire', live: false, closes: 1, currentCloseFails: false },
  { fault: 'checkpoint-current-live', live: false, closes: 1, currentCloseFails: true },
  { fault: 'validate-close-live', live: false, closes: 1, currentCloseFails: true },
  { fault: 'validate-close-after', live: false, closes: 1, currentCloseFails: false },
])(
  'retires the actual performance runner staging handle for $fault',
  async ({ fault, live, closes, currentCloseFails }) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-performance-retirement-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const databasePath = join(dataDir, 'sapilume.db');
    const db = openDatabase(databasePath, 1_000);
    try {
      runMigrations(db, defaultMigrationsDir);
      db.run("INSERT INTO app_installations VALUES ('performance-installation',43119,1,NULL,NULL)");
    } finally {
      db.close();
    }
    const entry = join(root, 'fault-runner.mjs');
    // Fault only the original SQLite handle methods. Archive, reconciliation,
    // sealing and the runner's finally block execute their built production path.
    writeFileSync(
      entry,
      `
    import { existsSync, realpathSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    let raw = ''; for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw);
    const { SqliteDatabase } = await import(pathToFileURL(input.dist + '/adapters/sqlite/database.js'));
    const originalClose = SqliteDatabase.prototype.close;
    const originalCheckpoint = SqliteDatabase.prototype.checkpointWriteAheadLog;
    const originalStatement = SqliteDatabase.prototype.statement;
    let stage = null, stagePath = null, stageCloses = 0, current = null;
    const identifyStage = db => {
      const path = db.all('PRAGMA database_list').find(row => row.name === 'main').file;
      if (path.includes('/.sapilume-restore-')) { stage = db; stagePath = path; return true; }
      if (path === realpathSync(input.databasePath)) current = db;
      return false;
    };
    SqliteDatabase.prototype.checkpointWriteAheadLog = function () {
      if (identifyStage(this) && input.fault.startsWith('checkpoint-')) throw new Error('injected checkpoint failure');
      return originalCheckpoint.call(this);
    };
    SqliteDatabase.prototype.statement = function (sql) {
      if (sql === 'SELECT installation_id FROM app_installations' &&
        input.fault.startsWith('validate-') && existsSync(input.databasePath + '.pre-restore') &&
        !identifyStage(this) && this === current) throw new Error('injected adopted validation failure');
      return originalStatement.call(this, sql);
    };
    SqliteDatabase.prototype.close = function () {
      if (identifyStage(this)) {
        stageCloses++;
        if (input.fault === 'close-after-retire') {
          originalClose.call(this); throw new Error('injected closed handle failure');
        }
        if (input.fault.endsWith('stage-live') || (input.fault === 'close-stage-retires' && stageCloses === 1))
          throw new Error('injected stage close failure');
      } else if (this === current && input.fault === 'checkpoint-current-live') throw new Error('injected current close failure');
      else if (this === current && input.fault.startsWith('validate-') && existsSync(input.databasePath + '.pre-restore')) {
        if (input.fault === 'validate-close-after') originalClose.call(this);
        throw new Error('injected adopted close failure');
      }
      return originalClose.call(this);
    };
    process.argv = [process.execPath, input.runner, input.dataDir, input.databasePath,
      input.root + '/archive.sapbk', 'performance-installation', '43119'];
    try { await import(pathToFileURL(input.runner)); }
    catch (error) {
      const messages = [], pending = [error], seen = new Set();
      while (pending.length) {
        const next = pending.pop(); if (!(next instanceof Error) || seen.has(next)) continue;
        seen.add(next); messages.push(next.message);
        if (next.cause) pending.push(next.cause);
        if (next instanceof AggregateError) pending.push(...next.errors);
      }
      process.send({ stageOpen: stage?.isOpen, stageExists: stagePath !== null && existsSync(stagePath),
        stageCloses, currentOpen: current?.isOpen, retiredExists: existsSync(input.databasePath + '.pre-restore'), messages });
      process.exitCode = 1;
    } finally {
      SqliteDatabase.prototype.close = originalClose;
      SqliteDatabase.prototype.checkpointWriteAheadLog = originalCheckpoint;
      SqliteDatabase.prototype.get = originalGet;
      if (stage?.isOpen) originalClose.call(stage);
      if (current?.isOpen) originalClose.call(current);
      process.disconnect();
    }
  `,
    );
    const resources = new TestProcessResourceOwner();
    const child = resources.trackChild(spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], detached: true }), true);
    let report: { stageOpen: boolean; stageExists: boolean; stageCloses: number; currentOpen: boolean; retiredExists: boolean; messages: string[] } | undefined;
    let stdout = '';
    let stderr = '';
    child.on('message', (value) => {
      report = value as typeof report;
    });
    child.stdout!.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stdin!.end(
      JSON.stringify({
        root,
        dataDir,
        databasePath,
        fault,
        dist: fileURLToPath(new URL('../../dist', import.meta.url)),
        runner: fileURLToPath(new URL('../../performance/backup-large-run-process.mjs', import.meta.url)),
      }),
    );
    try {
      expect(await closed, stderr).toEqual({ code: 1, signal: null });
      expect(report, stderr).toBeDefined();
      expect(report!.stageOpen).toBe(live);
      expect(report!.stageExists).toBe(live);
      expect(report!.stageCloses).toBe(closes);
      expect(report!.currentOpen).toBe(currentCloseFails);
      expect(report!.messages).toContain(
        fault.startsWith('validate-')
          ? 'injected adopted validation failure'
          : fault.startsWith('checkpoint-')
            ? 'injected checkpoint failure'
            : fault === 'close-after-retire'
              ? 'injected closed handle failure'
              : 'injected stage close failure',
      );
      if (fault.startsWith('validate-')) expect(report!.messages).toContain('injected adopted close failure');
      if (fault === 'checkpoint-current-live') expect(report!.messages).toContain('injected current close failure');
      expect(report!.retiredExists).toBe(fault === 'validate-close-live');
      expect(stdout).not.toContain('"databaseBytes"');
      const currentDb = openDatabase(databasePath, 1_000);
      try {
        expect(currentDb.pragmaValue('quick_check')).toBe('ok');
        expect(currentDb.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: fault === 'validate-close-live' ? 1 : 0 });
      } finally {
        currentDb.close();
      }
      if (fault === 'validate-close-live') {
        const retired = openDatabase(`${databasePath}.pre-restore`, 1_000);
        try {
          expect(retired.pragmaValue('quick_check')).toBe('ok');
          expect(retired.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: 0 });
        } finally {
          retired.close();
        }
      }
    } finally {
      await resources.close();
    }
  },
  15_000,
);
