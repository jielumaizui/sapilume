import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';

const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
const LOCK_TIMEOUT_MS = 60_000;
const STALE_LOCK_MS = 5 * 60_000;

function metadata(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function acquirePublicationLock(destination) {
  const lock = `${destination}.publish-lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      return () => rmSync(lock, { recursive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const existing = metadata(lock);
    if (existing === null) continue;
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error('GENERATED_DIRECTORY_PUBLICATION_LOCK_INVALID');
    }
    if (Date.now() - existing.mtimeMs > STALE_LOCK_MS) {
      const abandoned = `${lock}.abandoned-${process.pid}-${randomUUID()}`;
      try {
        renameSync(lock, abandoned);
        rmSync(abandoned, { recursive: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      continue;
    }
    if (Date.now() >= deadline) throw new Error('GENERATED_DIRECTORY_PUBLICATION_LOCK_TIMEOUT');
    Atomics.wait(LOCK_WAIT, 0, 0, 25);
  }
}

export class GeneratedDirectoryPublicationRecoveryRequiredError extends AggregateError {
  constructor({ publishError, restoreError, destination, backup }) {
    super([publishError, restoreError], 'GENERATED_DIRECTORY_PUBLICATION_RECOVERY_REQUIRED', { cause: publishError });
    this.name = 'GeneratedDirectoryPublicationRecoveryRequiredError';
    this.code = 'GENERATED_DIRECTORY_PUBLICATION_RECOVERY_REQUIRED';
    this.recovery = Object.freeze({
      owner: 'GENERATED_DIRECTORY_PUBLICATION_RECOVERY',
      destination,
      backup,
    });
  }
}

/**
 * Preserves the last complete generated directory until replacement is published.
 * A recovery-required error transfers backup ownership to error.recovery; callers
 * must not remove that path.
 */
export function replaceGeneratedDirectory(staging, destination, backup, operations = {}) {
  const rename = operations.rename ?? renameSync;
  if (metadata(staging)?.isDirectory() !== true || metadata(backup) !== null) {
    throw new Error('GENERATED_DIRECTORY_PUBLICATION_PRECONDITION_FAILED');
  }
  const release = acquirePublicationLock(destination);
  let operationFailed = false;
  let operationError;
  try {
    const previous = metadata(destination);
    if (previous !== null) {
      if (!previous.isDirectory() || previous.isSymbolicLink()) throw new Error('GENERATED_DIRECTORY_DESTINATION_INVALID');
      rename(destination, backup);
    }
    try {
      rename(staging, destination);
    } catch (publishError) {
      if (previous !== null && metadata(destination) === null) {
        try {
          rename(backup, destination);
        } catch (restoreError) {
          throw new GeneratedDirectoryPublicationRecoveryRequiredError({
            publishError,
            restoreError,
            destination,
            backup,
          });
        }
      }
      throw publishError;
    }
    if (previous !== null) rmSync(backup, { recursive: true });
  } catch (error) {
    operationFailed = true;
    operationError = error;
    throw error;
  } finally {
    try {
      release();
    } catch (error) {
      if (process.platform === 'win32' && operationFailed)
        throw new AggregateError([operationError, error], 'generated directory publication and lock release failed');
      throw error;
    }
  }
}
