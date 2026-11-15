import type { SqliteCheckpointPort } from '../adapters/sqlite/database-checkpoint-contract.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { PortableArchiveExportCoordinator } from './portable-archive-export.js';

interface AsyncClosable {
  close(): Promise<void>;
}

async function settleOwners(message: string, operations: readonly (() => Promise<void>)[]): Promise<void> {
  const results = await Promise.allSettled(operations.map(async (operation) => operation()));
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failures.length > 0) throw new AggregateError(failures, message);
}

export interface CoreStackLifecycle {
  /** Starts every post-HTTP owner-local background loop for this stack. */
  startBackgroundWork(intervalMs: number): void;
  /** Stops every background writer before a database close or replacement. */
  stopBackgroundWork(): Promise<void>;
  /** Closes non-DB children after all writers are stopped. */
  closeForDatabaseReplacement(): Promise<void>;
}

/** Coordinates shutdown order; durable state remains with the participating owners. */
export function createCoreStackLifecycle(input: {
  readonly databasePublication?: SqliteCheckpointPort;
  readonly durableWorkRunner: DurableWorkRunner;
  readonly portableArchive: PortableArchiveExportCoordinator;
  readonly humanReadableExport: { stop(): Promise<void> };
  readonly context: AsyncClosable;
  readonly officeParsePool: AsyncClosable;
  readonly capabilityRuntime?: { quiesce(): Promise<void> };
}): CoreStackLifecycle {
  const stopBackgroundWork = (): Promise<void> =>
    settleOwners('CORE_BACKGROUND_STOP_FAILED', [
      () => input.durableWorkRunner.stop(),
      () => input.portableArchive.stop(),
      () => input.humanReadableExport.stop(),
    ]);

  return {
    startBackgroundWork: (intervalMs) => {
      input.databasePublication?.enableAutomaticWriteAheadLogCheckpoints();
      input.durableWorkRunner.start(intervalMs, { initialPass: false });
      input.portableArchive.startMaintenance(intervalMs);
    },
    stopBackgroundWork,
    closeForDatabaseReplacement: async () => {
      await stopBackgroundWork();
      await settleOwners('CORE_CHILDREN_CLOSE_FAILED', [
        () => input.context.close(),
        () => input.officeParsePool.close(),
        async () => input.capabilityRuntime?.quiesce(),
      ]);
      await input.databasePublication?.drainWriteAheadLogCheckpoint();
    },
  };
}
