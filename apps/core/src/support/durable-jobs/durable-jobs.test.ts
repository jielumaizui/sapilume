import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteDurableJobRepository } from '../../adapters/sqlite/durable-job-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DurableJobRunner } from './durable-jobs.js';

describe('DurableJobRunner', () => {
  let dir: string;
  let db: SqliteDatabase;
  let jobs: SqliteDurableJobRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-jobs-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    jobs = new SqliteDurableJobRepository(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs a due job once and marks it done', () => {
    const done: string[] = [];
    const runner = new DurableJobRunner({
      jobs,
      handler: (_kind, referenceId) => {
        done.push(referenceId);
      },
      onTerminalFailure: () => undefined,
      maxAttempts: 3,
      baseDelayMs: 10,
    });
    const jobId = jobs.enqueue('connector-inbox-drain', 'inbox-1');

    expect(runner.runDueNow()).toBe(1);
    expect(done).toEqual(['inbox-1']);
    expect(jobs.dueJobs(Date.now())).toEqual([]);
    expect(runner.runDueNow()).toBe(0);
    expect(jobId).toEqual(expect.any(String));
  });

  it('reschedules with backoff and fails terminally after max attempts', () => {
    const terminal: string[] = [];
    const runner = new DurableJobRunner({
      jobs,
      handler: () => {
        throw new Error('always fails');
      },
      onTerminalFailure: (_kind, referenceId) => {
        terminal.push(referenceId);
      },
      maxAttempts: 2,
      baseDelayMs: 10,
    });
    const jobId = jobs.enqueue('connector-inbox-drain', 'inbox-2');

    runner.runDueNow();
    expect(jobs.attemptsOf(jobId)).toBe(1);
    // rescheduled into the future: not due right now
    expect(jobs.dueJobs(Date.now())).toEqual([]);

    // force due and run to terminal
    db.run('UPDATE app_durable_jobs SET next_run_at_ms = ? WHERE job_id = ?', Date.now() - 1, jobId);
    runner.runDueNow();
    expect(terminal).toEqual(['inbox-2']);
    expect(jobs.dueJobs(Date.now() + 60_000)).toEqual([]);
  });
});
