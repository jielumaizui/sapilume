export const WINDOWS_CHECKPOINT_QUIET_MS = 250;
export const WINDOWS_CHECKPOINT_MIN_INTERVAL_MS = 1_000;
export const WINDOWS_CHECKPOINT_MAX_DEFERRAL_MS = 8_000;
export const WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES = 512 * 1024 * 1024;

function assertMonotonicMs(value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error('SQLITE_CHECKPOINT_MONOTONIC_TIME_INVALID');
}

/**
 * The Windows adapter's one pending publication record. It coalesces writes
 * without moving the first-pending deadline. Physical-WAL high water bypasses
 * only the minimum interval, never the writer-quiet fence; the fixed maximum
 * deferral still bounds a sustained writer.
 */
export class WindowsCheckpointPublication {
  private generation: bigint | undefined;
  private pendingSinceMonotonicMs = 0;
  private physicalWalEmergencyArmed = true;
  private lastWriteAtMonotonicMs = 0;

  get pending(): boolean {
    return this.generation !== undefined;
  }

  register(generation: bigint, nowMonotonicMs: number): void {
    if (generation < 0n) throw new Error('SQLITE_CHECKPOINT_GENERATION_INVALID');
    assertMonotonicMs(nowMonotonicMs);
    if (this.generation === undefined) {
      this.generation = generation;
      this.pendingSinceMonotonicMs = nowMonotonicMs;
    } else if (generation > this.generation) this.generation = generation;
    this.lastWriteAtMonotonicMs = nowMonotonicMs;
  }

  dueInMs(nowMonotonicMs: number, lastStartedAtMonotonicMs: number, physicalWalBytes: number): number | undefined {
    assertMonotonicMs(nowMonotonicMs);
    if (!Number.isFinite(lastStartedAtMonotonicMs)) {
      if (lastStartedAtMonotonicMs !== Number.NEGATIVE_INFINITY) throw new Error('SQLITE_CHECKPOINT_MONOTONIC_TIME_INVALID');
    } else assertMonotonicMs(lastStartedAtMonotonicMs);
    if (!Number.isSafeInteger(physicalWalBytes) || physicalWalBytes < 0) throw new Error('SQLITE_CHECKPOINT_WAL_SIZE_INVALID');
    if (this.generation === undefined) return undefined;
    if (physicalWalBytes < WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES) this.physicalWalEmergencyArmed = true;
    const physicalWalEmergency = this.physicalWalEmergencyArmed && physicalWalBytes >= WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES;
    const quietAt = this.lastWriteAtMonotonicMs + WINDOWS_CHECKPOINT_QUIET_MS;
    const intervalAt = physicalWalEmergency ? nowMonotonicMs : lastStartedAtMonotonicMs + WINDOWS_CHECKPOINT_MIN_INTERVAL_MS;
    const ordinaryAt = Math.max(quietAt, intervalAt);
    const forcedAt = this.pendingSinceMonotonicMs + WINDOWS_CHECKPOINT_MAX_DEFERRAL_MS;
    return Math.max(0, Math.min(ordinaryAt, forcedAt) - nowMonotonicMs);
  }

  takeDue(nowMonotonicMs: number, lastStartedAtMonotonicMs: number, physicalWalBytes: number): bigint | undefined {
    if (this.dueInMs(nowMonotonicMs, lastStartedAtMonotonicMs, physicalWalBytes) !== 0 || this.generation === undefined) return undefined;
    return this.takePending(physicalWalBytes);
  }

  /** Explicit wait/drain boundaries bypass only the background cadence. */
  takeNow(physicalWalBytes: number): bigint | undefined {
    if (!Number.isSafeInteger(physicalWalBytes) || physicalWalBytes < 0) throw new Error('SQLITE_CHECKPOINT_WAL_SIZE_INVALID');
    if (this.generation === undefined) return undefined;
    return this.takePending(physicalWalBytes);
  }

  private takePending(physicalWalBytes: number): bigint {
    const generation = this.generation;
    if (generation === undefined) throw new Error('SQLITE_CHECKPOINT_PUBLICATION_ABSENT');
    // PASSIVE resets logical WAL progress but does not have to shrink the
    // physical file. Treat a high physical extent as one emergency edge until
    // a later observation below the threshold rearms it; it is not a hard cap.
    if (physicalWalBytes >= WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES) this.physicalWalEmergencyArmed = false;
    this.generation = undefined;
    this.pendingSinceMonotonicMs = 0;
    this.lastWriteAtMonotonicMs = 0;
    return generation;
  }

  /** Restores one taken generation without discarding newer coalesced work. */
  restore(takenGeneration: bigint, nowMonotonicMs: number): void {
    assertMonotonicMs(nowMonotonicMs);
    if (takenGeneration < 0n) throw new Error('SQLITE_CHECKPOINT_GENERATION_INVALID');
    if (this.generation === undefined || takenGeneration > this.generation) {
      this.generation = takenGeneration;
    }
    // A retry gets a fresh bounded backoff while writes arriving during the
    // child remain merged into the newest generation above.
    this.pendingSinceMonotonicMs = nowMonotonicMs;
    this.lastWriteAtMonotonicMs = nowMonotonicMs;
  }

  /** A synchronous checkpoint can acknowledge only work at or below its cut. */
  acknowledgeThrough(checkpointedGeneration: bigint): void {
    if (checkpointedGeneration < 0n) throw new Error('SQLITE_CHECKPOINT_GENERATION_INVALID');
    if (this.generation !== undefined && this.generation <= checkpointedGeneration) {
      this.generation = undefined;
      this.pendingSinceMonotonicMs = 0;
      this.lastWriteAtMonotonicMs = 0;
    }
  }
}
