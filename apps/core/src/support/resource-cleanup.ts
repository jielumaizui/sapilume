/**
 * Runs every cleanup operation and preserves the primary failure as the first
 * error. A cleanup failure must never replace the error that caused cleanup.
 */
export function cleanupAndRethrow(primary: unknown, message: string, cleanups: ReadonlyArray<() => void>): never {
  const failures: unknown[] = [primary];
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw primary;
  }
  throw new AggregateError(failures, message);
}

/** Runs every cleanup operation, reporting all failures together. */
export function runAllCleanups(message: string, cleanups: ReadonlyArray<() => void>): void {
  const failures: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, message);
  }
}

/** One platform-owned contract for preserving the host's cleanup semantics. */
export interface ResourceCleanupPolicy {
  run(message: string, cleanups: readonly (() => void)[]): void;
  rethrow(primary: unknown, message: string, cleanups: readonly (() => void)[]): never;
}

function runSequentialCleanups(cleanups: readonly (() => void)[]): void {
  for (const cleanup of cleanups) cleanup();
}

export const baselineResourceCleanupPolicy: ResourceCleanupPolicy = Object.freeze({
  run: (_message: string, cleanups: readonly (() => void)[]) => runSequentialCleanups(cleanups),
  rethrow(primary: unknown, _message: string, cleanups: readonly (() => void)[]): never {
    runSequentialCleanups(cleanups);
    throw primary;
  },
});

export const windowsResourceCleanupPolicy: ResourceCleanupPolicy = Object.freeze({
  run: runAllCleanups,
  rethrow: cleanupAndRethrow,
});

export function resourceCleanupPolicyFor(platformKind: string): ResourceCleanupPolicy {
  return platformKind === 'windows' || platformKind === 'win32' ? windowsResourceCleanupPolicy : baselineResourceCleanupPolicy;
}

export const productionResourceCleanupPolicy = resourceCleanupPolicyFor(process.platform);
