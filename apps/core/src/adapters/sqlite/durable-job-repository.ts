import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';

export interface DurableJobRecord {
  readonly jobId: string;
  readonly kind: string;
  readonly referenceId: string;
  readonly status: 'pending' | 'done' | 'failed';
  readonly attempts: number;
}

interface JobRow {
  job_id: string;
  kind: string;
  reference_id: string;
  status: string;
  attempts: number;
}

/**
 * Minimal durable jobs (app_durable_jobs): accepted work that must survive a
 * restart. Jobs are enqueued in the same transaction as the state that
 * creates the work, and handlers are idempotent.
 */
export class SqliteDurableJobRepository {
  constructor(private readonly db: SqliteDatabase) {}

  enqueue(kind: 'connector-inbox-drain', referenceId: string): string {
    const jobId = randomUUID();
    this.db.run(
      `INSERT INTO app_durable_jobs (job_id, kind, reference_id, status, attempts, next_run_at_ms, created_at_ms)
       VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
      jobId,
      kind,
      referenceId,
      Date.now(),
      Date.now(),
    );
    return jobId;
  }

  dueJobs(nowMs: number): DurableJobRecord[] {
    return this.db
      .all<JobRow>(
        `SELECT job_id, kind, reference_id, status, attempts FROM app_durable_jobs
         WHERE status = 'pending' AND next_run_at_ms <= ?
         ORDER BY created_at_ms`,
        nowMs,
      )
      .map((row) => ({
        jobId: row.job_id,
        kind: row.kind,
        referenceId: row.reference_id,
        status: row.status as 'pending',
        attempts: row.attempts,
      }));
  }

  markDone(jobId: string): void {
    this.db.run(
      `UPDATE app_durable_jobs SET status = 'done', finished_at_ms = ? WHERE job_id = ? AND status = 'pending'`,
      Date.now(),
      jobId,
    );
  }

  reschedule(jobId: string, nextRunAtMs: number): void {
    this.db.run(
      `UPDATE app_durable_jobs
       SET attempts = attempts + 1, next_run_at_ms = ?
       WHERE job_id = ? AND status = 'pending'`,
      nextRunAtMs,
      jobId,
    );
  }

  markFailed(jobId: string): void {
    this.db.run(
      `UPDATE app_durable_jobs SET status = 'failed', attempts = attempts + 1, finished_at_ms = ?
       WHERE job_id = ? AND status = 'pending'`,
      Date.now(),
      jobId,
    );
  }

  attemptsOf(jobId: string): number {
    const row = this.db.get<{ attempts: number }>(
      'SELECT attempts FROM app_durable_jobs WHERE job_id = ?',
      jobId,
    );
    return row?.attempts ?? 0;
  }
}
