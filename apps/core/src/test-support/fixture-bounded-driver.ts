interface FixtureBoundedDriverOptions {
  readonly label: string;
  readonly fixtureItemCount: number;
  readonly batchSize: number;
}

interface FixturePageProgress {
  readonly itemCount: number;
  readonly nextCursor: string | null;
}

export interface FixtureBoundedDriver {
  readonly signal: AbortSignal;
  recordPage(progress: FixturePageProgress): void;
  recordWorkBatch(workIds: readonly string[]): void;
  recordRemainingWork(remainingWorkItems: number): void;
  assertWorkComplete(): void;
  dispose(): void;
}

/**
 * Gives test-owned pagination and drain loops an exit condition that cannot be
 * controlled by the system under test. The fixture denominator is frozen when
 * the driver is created; repeated cursors, repeated work, and zero progress
 * abort the shared signal before failing the test.
 */
export function createFixtureBoundedDriver(options: FixtureBoundedDriverOptions): FixtureBoundedDriver {
  if (!Number.isSafeInteger(options.fixtureItemCount) || options.fixtureItemCount < 0) {
    throw new Error(`${options.label}: fixtureItemCount must be a non-negative safe integer`);
  }
  if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1) {
    throw new Error(`${options.label}: batchSize must be a positive safe integer`);
  }

  const controller = new AbortController();
  const maximumPages = Math.ceil(options.fixtureItemCount / options.batchSize);
  const maximumWorkBatches = options.fixtureItemCount;
  const seenCursors = new Set<string>();
  const seenWorkIds = new Set<string>();
  let pageCount = 0;
  let pagedItemCount = 0;
  let workBatchCount = 0;
  let processedWorkItemCount = 0;
  let remainingWorkItems = options.fixtureItemCount;

  const fail = (reason: string): never => {
    controller.abort(reason);
    throw new Error(`${options.label}: ${reason}`);
  };
  const checkActive = (): void => {
    if (controller.signal.aborted) fail('driver used after teardown');
  };

  return {
    signal: controller.signal,
    recordPage({ itemCount, nextCursor }): void {
      checkActive();
      if (!Number.isSafeInteger(itemCount) || itemCount < 0 || itemCount > options.batchSize) {
        fail('page size is outside the fixture contract');
      }
      pageCount += 1;
      pagedItemCount += itemCount;
      if (pageCount > maximumPages || pagedItemCount > options.fixtureItemCount) {
        fail('page count exceeded the fixture-derived maximum');
      }
      if (nextCursor !== null) {
        if (itemCount === 0) fail('non-terminal page made zero progress');
        if (seenCursors.has(nextCursor)) fail(`cursor repeated: ${nextCursor}`);
        seenCursors.add(nextCursor);
        if (pageCount === maximumPages) fail('non-terminal cursor exceeded the fixture-derived maximum');
        return;
      }
      if (pagedItemCount !== options.fixtureItemCount) {
        fail(`terminal page covered ${pagedItemCount} of ${options.fixtureItemCount} fixture items`);
      }
    },
    recordWorkBatch(workIds): void {
      checkActive();
      if (workIds.length < 1 || workIds.length > options.batchSize) {
        fail('work batch size is outside the fixture contract');
      }
      workBatchCount += 1;
      if (workBatchCount > maximumWorkBatches) fail('work batches exceeded the fixture-derived maximum');
      for (const workId of workIds) {
        if (seenWorkIds.has(workId)) fail(`work repeated without progress: ${workId}`);
        seenWorkIds.add(workId);
      }
      processedWorkItemCount += workIds.length;
      if (processedWorkItemCount > options.fixtureItemCount) fail('processed work exceeded the fixture denominator');
    },
    recordRemainingWork(nextRemainingWorkItems): void {
      checkActive();
      if (!Number.isSafeInteger(nextRemainingWorkItems) || nextRemainingWorkItems < 0) {
        fail('remaining work must be a non-negative safe integer');
      }
      workBatchCount += 1;
      if (workBatchCount > maximumWorkBatches) fail('work batches exceeded the fixture-derived maximum');
      if (nextRemainingWorkItems >= remainingWorkItems) {
        fail(`remaining work did not decrease: ${remainingWorkItems}`);
      }
      remainingWorkItems = nextRemainingWorkItems;
    },
    assertWorkComplete(): void {
      checkActive();
      if (seenWorkIds.size > 0 && processedWorkItemCount !== options.fixtureItemCount) {
        fail(`drain processed ${processedWorkItemCount} of ${options.fixtureItemCount} fixture items`);
      }
      if (seenWorkIds.size === 0 && remainingWorkItems !== 0) {
        fail(`drain left ${remainingWorkItems} fixture items`);
      }
    },
    dispose(): void {
      controller.abort('fixture driver teardown');
    },
  };
}
