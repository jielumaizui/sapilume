import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';

interface ResidentSnapshot {
  readonly residentBytes: number;
  readonly birthToken: bigint;
  readonly exitToken: bigint;
}

export interface ResidentTreeSnapshot extends ResidentSnapshot {
  readonly childResidentBytes: number;
  readonly totalResidentBytes: number;
  readonly processCount: number;
}

interface ResidentNative {
  snapshot(pid: number, expectedBirth?: bigint): ResidentSnapshot;
  treeSnapshot(pid: number, expectedBirth?: bigint): ResidentTreeSnapshot;
}

export interface BoundResidentReader {
  readonly pid: number;
  readonly birthToken: bigint;
  read(signal?: AbortSignal): Promise<number>;
  readTree(signal?: AbortSignal): Promise<ResidentTreeSnapshot>;
  dispose(): void;
}

function nativeResidentReader(): ResidentNative {
  if (process.platform !== 'darwin' && process.platform !== 'win32') throw new Error('Native RSS reader requires macOS or Windows');
  return createRequire(import.meta.url)('./build/Release/resident_reader.node') as ResidentNative;
}

/** The current process cannot be recycled while it executes this bounded native read. */
export function readCurrentResidentTree(): ResidentTreeSnapshot {
  return nativeResidentReader().treeSnapshot(process.pid);
}

/** Bind before measurement; each read queries the external process again. */
export function bindResidentReader(child: ChildProcess): BoundResidentReader {
  const { snapshot, treeSnapshot } = nativeResidentReader();
  const pid = child.pid;
  if (pid === undefined) throw new Error('RSS child has no process id');
  let disposed = false;
  const assertLive = (signal?: AbortSignal): void => {
    if (disposed) throw new Error('RSS reader disposed');
    if (signal?.aborted === true) throw new Error('RSS read cancelled', { cause: signal.reason });
    if (child.pid !== pid || child.exitCode !== null || child.signalCode !== null) throw new Error('RSS child identity ended');
  };
  assertLive();
  const { birthToken } = snapshot(pid);
  return Object.freeze({
    pid,
    birthToken,
    async read(signal?: AbortSignal): Promise<number> {
      assertLive(signal);
      const result = snapshot(pid, birthToken);
      assertLive(signal);
      return result.residentBytes;
    },
    async readTree(signal?: AbortSignal): Promise<ResidentTreeSnapshot> {
      assertLive(signal);
      const result = treeSnapshot(pid, birthToken);
      assertLive(signal);
      return result;
    },
    dispose(): void {
      disposed = true;
    },
  });
}
