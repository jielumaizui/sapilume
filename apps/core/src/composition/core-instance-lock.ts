import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';

interface LockOwner {
  pid: number;
  token: string;
  acquiredAtMs: number;
}

export class CoreAlreadyRunning extends Error {
  readonly code = 'CORE_ALREADY_RUNNING';

  constructor(
    readonly dataDir: string,
    readonly ownerPid: number | null,
  ) {
    super(
      ownerPid === null
        ? `another Sapilume core owns ${dataDir}`
        : `Sapilume core process ${ownerPid} already owns ${dataDir}`,
    );
    this.name = 'CoreAlreadyRunning';
  }
}

export interface CoreInstanceLock {
  readonly dataDir: string;
  release(): void;
}

function readOwner(ownerFile: string): LockOwner | null {
  try {
    const value = JSON.parse(readFileSync(ownerFile, 'utf8')) as Partial<LockOwner>;
    return Number.isInteger(value.pid) && typeof value.token === 'string'
      ? {
          pid: value.pid as number,
          token: value.token,
          acquiredAtMs:
            typeof value.acquiredAtMs === 'number' ? value.acquiredAtMs : 0,
        }
      : null;
  } catch {
    return null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Owns one canonical data directory before SQLite is opened. `mkdir` is the
 * atomic arbitration point; the owner token prevents an old process from
 * deleting a newer process's lock during shutdown.
 */
export function acquireCoreInstanceLock(requestedDataDir: string): CoreInstanceLock {
  mkdirSync(requestedDataDir, { recursive: true });
  const dataDir = realpathSync(requestedDataDir);
  const lockDir = join(dataDir, '.sapilume-core.lock');
  const ownerFile = join(lockDir, 'owner.json');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomUUID();
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(
        ownerFile,
        JSON.stringify({ pid: process.pid, token, acquiredAtMs: Date.now() } satisfies LockOwner),
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );

      let released = false;
      return {
        dataDir,
        release() {
          if (released) {
            return;
          }
          released = true;
          const current = readOwner(ownerFile);
          if (current?.token === token) {
            rmSync(lockDir, { recursive: true, force: true });
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        rmSync(lockDir, { recursive: true, force: true });
        throw error;
      }

      const owner = readOwner(ownerFile);
      if (owner && processIsAlive(owner.pid)) {
        throw new CoreAlreadyRunning(dataDir, owner.pid);
      }

      // A just-created lock can briefly exist before owner.json is written.
      // Treat it as live for a bounded interval instead of stealing it.
      if (!owner) {
        const ageMs = Date.now() - statSync(lockDir).mtimeMs;
        if (ageMs < config.coreInstanceLockPublicationGraceMs.value) {
          throw new CoreAlreadyRunning(dataDir, null);
        }
      }

      const staleDir = `${lockDir}.stale-${randomUUID()}`;
      try {
        renameSync(lockDir, staleDir);
        rmSync(staleDir, { recursive: true, force: true });
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw renameError;
        }
      }
    }
  }

  throw new CoreAlreadyRunning(dataDir, null);
}
