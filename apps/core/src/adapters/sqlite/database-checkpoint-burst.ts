export const WINDOWS_CHECKPOINT_BURST_ATTEMPT_LIMIT = 2;

/** One immutable target-generation budget; mixed outcomes cannot reset it. */
export class WindowsCheckpointBurst {
  private readonly failures: unknown[] = [];
  private attempts = 0;

  constructor(readonly targetGeneration: bigint) {
    if (targetGeneration < 0n) throw new Error('SQLITE_CHECKPOINT_GENERATION_INVALID');
  }

  get canAttempt(): boolean {
    return this.attempts < WINDOWS_CHECKPOINT_BURST_ATTEMPT_LIMIT;
  }

  beginAttempt(): void {
    if (!this.canAttempt) throw new Error('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
    this.attempts += 1;
  }

  recordFailure(failure: unknown): void {
    if (this.attempts === 0 || this.failures.length >= this.attempts) throw new Error('SQLITE_CHECKPOINT_BURST_STATE_INVALID');
    this.failures.push(failure);
  }

  exhaustedFailure(): Error {
    if (this.canAttempt || this.failures.length !== this.attempts) throw new Error('SQLITE_CHECKPOINT_BURST_STATE_INVALID');
    return new AggregateError(this.failures, `SQLITE_CHECKPOINT_BURST_EXHAUSTED:${this.targetGeneration}`);
  }
}
