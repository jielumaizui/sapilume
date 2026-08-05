/**
 * Runs every cleanup operation and preserves the primary failure as the first
 * error. A cleanup failure must never replace the error that caused cleanup.
 */
export function cleanupAndRethrow(
  primary: unknown,
  message: string,
  cleanups: ReadonlyArray<() => void>,
): never {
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
export function runAllCleanups(
  message: string,
  cleanups: ReadonlyArray<() => void>,
): void {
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
