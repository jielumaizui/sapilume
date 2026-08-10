import type { BackupOperationProgress } from '../adapters/loopback-http/contracts/system.js';
import type { BackupIoProgress } from './backup-restore.js';

/** Process-local observable progress; it is never backup or restore truth. */
export class BackupProgressTracker {
  private current: BackupOperationProgress = { state: 'IDLE' };

  status(): BackupOperationProgress {
    return this.current;
  }

  begin(operation: 'CREATE' | 'RESTORE'): void {
    const now = Date.now();
    this.current = {
      state: 'RUNNING',
      operation,
      phase: 'PREFLIGHT',
      processedBytes: 0,
      totalBytes: null,
      startedAtMs: now,
      updatedAtMs: now,
    };
  }

  update(progress: BackupIoProgress): void {
    if (this.current.state !== 'RUNNING') return;
    this.current = { ...this.current, ...progress, updatedAtMs: Date.now() };
  }

  end(): void {
    this.current = { state: 'IDLE' };
  }
}
