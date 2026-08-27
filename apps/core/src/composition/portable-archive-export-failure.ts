import type { PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';

export interface PortableArchiveExportResult {
  readonly sha256: string;
  readonly bytes: number;
}

/** Sole platform-aware settlement owner for an export that left the main path. */
export async function settlePortableArchiveExportFailure(input: {
  readonly primary: unknown;
  readonly platformPolicy: Pick<PortableArchivePlatformPolicy, 'cleanup' | 'strictCleanupReceipts'>;
  readonly publishingStarted: boolean;
  readonly relationshipCleanups: readonly (() => void)[];
  readonly transientCleanups: readonly (() => void)[];
  readonly recoverPublication: () => Promise<PortableArchiveExportResult | null>;
  readonly failAndCleanup: () => void;
}): Promise<PortableArchiveExportResult> {
  if (!input.platformPolicy.strictCleanupReceipts) {
    input.platformPolicy.cleanup.run('portable relationship-index cleanup failed', input.relationshipCleanups);
    if (input.publishingStarted) {
      const recovered = await input.recoverPublication();
      if (recovered !== null) return recovered;
      throw input.primary;
    }
    for (const cleanup of input.transientCleanups) {
      try {
        cleanup();
      } catch {
        /* baseline leaves unresolved owner paths for durable recovery */
      }
    }
    input.failAndCleanup();
    throw input.primary;
  }

  const failures: unknown[] = [];
  for (const cleanup of input.relationshipCleanups) {
    try {
      cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (input.publishingStarted) {
    try {
      const recovered = await input.recoverPublication();
      if (recovered !== null && failures.length === 0) return recovered;
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw new AggregateError([input.primary, ...failures], 'portable publication and recovery both failed');
    throw input.primary;
  }
  for (const cleanup of [...input.transientCleanups, input.failAndCleanup]) {
    try {
      cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError([input.primary, ...failures], 'portable export and cleanup both failed');
  throw input.primary;
}
