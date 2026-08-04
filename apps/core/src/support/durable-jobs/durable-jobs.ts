import type { SqliteDurableJobRepository } from '../../adapters/sqlite/durable-job-repository.js';

/**
 * Minimal Durable Job runner: drains due jobs with bounded exponential
 * backoff, resumes pending work after a restart, and hands terminal failures
 * to the owning module (which clears payloads and keeps state visible).
 */
export class DurableJobRunner {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly dependencies: {
      jobs: SqliteDurableJobRepository;
      handler: (kind: string, referenceId: string) => void;
      onTerminalFailure: (kind: string, referenceId: string) => void;
      maxAttempts: number;
      baseDelayMs: number;
    },
  ) {}

  /** Processes every due job once. Returns the number of jobs attempted. */
  runDueNow(): number {
    const now = Date.now();
    const due = this.dependencies.jobs.dueJobs(now);
    for (const job of due) {
      try {
        this.dependencies.handler(job.kind, job.referenceId);
        this.dependencies.jobs.markDone(job.jobId);
      } catch {
        const attempts = this.dependencies.jobs.attemptsOf(job.jobId) + 1;
        if (attempts >= this.dependencies.maxAttempts) {
          this.dependencies.jobs.markFailed(job.jobId);
          this.dependencies.onTerminalFailure(job.kind, job.referenceId);
        } else {
          this.dependencies.jobs.reschedule(
            job.jobId,
            now + this.dependencies.baseDelayMs * 2 ** (attempts - 1),
          );
        }
      }
    }
    return due.length;
  }

  start(intervalMs: number): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      try {
        this.runDueNow();
      } catch {
        // a runner tick must never crash the core
      }
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
