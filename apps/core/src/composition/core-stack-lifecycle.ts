import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { PortableArchiveExportCoordinator } from './portable-archive-export.js';

interface AsyncClosable {
  close(): Promise<void>;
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
  readonly durableWorkRunner: DurableWorkRunner;
  readonly portableArchive: PortableArchiveExportCoordinator;
  readonly humanReadableExport: { stop(): Promise<void> };
  readonly context: AsyncClosable;
  readonly officeParsePool: AsyncClosable;
  readonly capabilityRuntime?: { quiesce(): Promise<void> };
}): CoreStackLifecycle {
  return {
    startBackgroundWork: (intervalMs) => {
      input.durableWorkRunner.start(intervalMs, { initialPass: false });
      input.portableArchive.startMaintenance(intervalMs);
    },
    stopBackgroundWork: () => Promise.all([input.durableWorkRunner.stop(), input.portableArchive.stop()]).then(() => undefined),
    closeForDatabaseReplacement: () =>
      Promise.all([input.portableArchive.stop(), input.context.close(), input.officeParsePool.close(), input.capabilityRuntime?.quiesce()]).then(
        () => undefined,
      ),
  };
}
