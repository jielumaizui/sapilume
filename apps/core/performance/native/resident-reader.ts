import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';

interface ResidentSnapshot {
  readonly residentBytes: number;
  readonly startAbstime: bigint;
  readonly exitAbstime: bigint;
}

interface ResidentNative {
  snapshot(pid: number, expectedBirth?: bigint): ResidentSnapshot;
}

export interface BoundResidentReader {
  readonly pid: number;
  readonly startAbstime: bigint;
  read(signal?: AbortSignal): Promise<number>;
  dispose(): void;
}

/** Bind before measurement; each read queries the external process again. */
export function bindResidentReader(child: ChildProcess): BoundResidentReader {
  if (process.platform !== 'darwin') throw new Error('Darwin RSS reader requires Darwin');
  const { snapshot } = createRequire(import.meta.url)('./build/Release/resident_reader.node') as ResidentNative;
  const pid = child.pid;
  if (pid === undefined) throw new Error('RSS child has no process id');
  let disposed = false;
  const assertLive = (signal?: AbortSignal): void => {
    if (disposed) throw new Error('RSS reader disposed');
    if (signal?.aborted === true) throw new Error('RSS read cancelled', { cause: signal.reason });
    if (child.pid !== pid || child.exitCode !== null || child.signalCode !== null) throw new Error('RSS child identity ended');
  };
  assertLive();
  const { startAbstime } = snapshot(pid);
  return Object.freeze({
    pid,
    startAbstime,
    async read(signal?: AbortSignal): Promise<number> {
      assertLive(signal);
      const result = snapshot(pid, startAbstime);
      assertLive(signal);
      return result.residentBytes;
    },
    dispose(): void {
      disposed = true;
    },
  });
}
