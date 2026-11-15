import { expect, it, vi } from 'vitest';
import { OfficeWorkerRetirementFailure } from '../modules/source-evidence/windows-office-worker-pool.js';
import { createCoreStackLifecycle } from './core-stack-lifecycle.js';
import {
  createWindowsCoreStackLifecycle,
  retireWindowsCoreStackDatabase,
  WindowsCoreStackRetirementFailure,
  windowsDatabaseReplacementDisposition,
} from './windows-core-stack-lifecycle.js';

function closedWriteAheadLog(checkpointOutcome: 'DRAINED' | 'QUIESCED') {
  return {
    kind: 'WINDOWS_SQLITE_CLOSED_WAL' as const,
    checkpointOutcome,
    databasePath: 'live.db',
    writeGeneration: 1n,
    checkpointedWriteGeneration: checkpointOutcome === 'DRAINED' ? 1n : 0n,
    physicalFiles: [{ path: 'live.db', device: 1n, inode: 1n, bytes: 1n }],
  };
}

function databaseOwner(drainImplementation: () => Promise<void> = async () => undefined) {
  let checkpointOutcome: 'DRAINED' | 'QUIESCED' = 'DRAINED';
  const drainWriteAheadLogCheckpoint = vi.fn(async () => {
    try {
      await drainImplementation();
      checkpointOutcome = 'DRAINED';
    } catch (error) {
      checkpointOutcome = 'QUIESCED';
      throw error;
    }
  });
  return {
    isOpen: true,
    enableAutomaticWriteAheadLogCheckpoints: vi.fn(),
    waitForWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    waitForActiveWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    drainWriteAheadLogCheckpoint,
    close: vi.fn(function (this: { isOpen: boolean }) {
      this.isOpen = false;
    }),
    closeRetiredWriteAheadLog: vi.fn(function (this: { isOpen: boolean }) {
      this.isOpen = false;
      return closedWriteAheadLog(checkpointOutcome);
    }),
  };
}

function owners(
  input: {
    readonly durableStop?: () => Promise<void>;
    readonly portableStop?: () => Promise<void>;
    readonly humanExportStop?: () => Promise<void>;
    readonly contextClose?: () => Promise<void>;
    readonly officeClose?: () => Promise<void>;
    readonly cliClose?: () => Promise<void>;
    readonly database?: ReturnType<typeof databaseOwner>;
  } = {},
) {
  return {
    durableWorkRunner: {
      start: vi.fn(),
      stop: vi.fn(input.durableStop ?? (async () => undefined)),
    },
    portableArchive: {
      startMaintenance: vi.fn(),
      stop: vi.fn(input.portableStop ?? (async () => undefined)),
    },
    humanReadableExport: { stop: vi.fn(input.humanExportStop ?? (async () => undefined)) },
    context: { close: vi.fn(input.contextClose ?? (async () => undefined)) },
    officeParsePool: { close: vi.fn(input.officeClose ?? (async () => undefined)) },
    cliProcesses: { close: vi.fn(input.cliClose ?? (async () => undefined)) },
    database: input.database ?? databaseOwner(),
  };
}

it('keeps the baseline lifecycle independent of Windows checkpoint state', async () => {
  const input = owners();
  const lifecycle = createCoreStackLifecycle(input as never);

  lifecycle.startBackgroundWork(100);
  expect(input.durableWorkRunner.start).toHaveBeenCalledWith(100, { initialPass: false });
  expect(input.portableArchive.startMaintenance).toHaveBeenCalledWith(100);
  expect(input.database.enableAutomaticWriteAheadLogCheckpoints).not.toHaveBeenCalled();

  await lifecycle.stopBackgroundWork();
  await lifecycle.closeForDatabaseReplacement();
  expect(input.durableWorkRunner.stop).toHaveBeenCalledTimes(2);
  expect(input.portableArchive.stop).toHaveBeenCalledTimes(2);
  expect(input.humanReadableExport.stop).toHaveBeenCalledTimes(2);
  expect(input.context.close).toHaveBeenCalledOnce();
  expect(input.officeParsePool.close).toHaveBeenCalledOnce();
});

it('drains the macOS checkpoint owner only after every writer and child settles', async () => {
  let releaseChild!: () => void;
  const childClosed = new Promise<void>((resolve) => {
    releaseChild = resolve;
  });
  const input = owners({ contextClose: () => childClosed });
  const lifecycle = createCoreStackLifecycle({ ...input, databasePublication: input.database } as never);
  lifecycle.startBackgroundWork(100);
  expect(input.database.enableAutomaticWriteAheadLogCheckpoints).toHaveBeenCalledOnce();
  const close = lifecycle.closeForDatabaseReplacement();
  await Promise.resolve();
  expect(input.database.drainWriteAheadLogCheckpoint).not.toHaveBeenCalled();
  releaseChild();
  await close;
  expect(input.database.drainWriteAheadLogCheckpoint).toHaveBeenCalledOnce();
  expect(input.database.drainWriteAheadLogCheckpoint.mock.invocationCallOrder[0]).toBeGreaterThan(input.context.close.mock.invocationCallOrder[0]!);
  expect(input.database.drainWriteAheadLogCheckpoint.mock.invocationCallOrder[0]).toBeGreaterThan(input.humanReadableExport.stop.mock.invocationCallOrder[0]!);
});

it('preserves a macOS writer failure and never drains its still-owned database', async () => {
  const primary = new Error('writer still owns database');
  const input = owners({
    humanExportStop: async () => {
      throw primary;
    },
  });
  const lifecycle = createCoreStackLifecycle({ ...input, databasePublication: input.database } as never);
  await expect(lifecycle.closeForDatabaseReplacement()).rejects.toMatchObject({ errors: [primary] });
  expect(input.database.drainWriteAheadLogCheckpoint).not.toHaveBeenCalled();
  expect(input.context.close).not.toHaveBeenCalled();
});

it('retains macOS database replacement until checkpoint drain settles', async () => {
  let finishDrain!: () => void;
  const drain = new Promise<void>((resolve) => {
    finishDrain = resolve;
  });
  const input = owners({ database: databaseOwner(() => drain) });
  const lifecycle = createCoreStackLifecycle({ ...input, databasePublication: input.database } as never);
  let closed = false;
  const close = lifecycle.closeForDatabaseReplacement().then(() => {
    closed = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(input.database.drainWriteAheadLogCheckpoint).toHaveBeenCalledOnce();
  expect(closed).toBe(false);
  finishDrain();
  await close;
  expect(closed).toBe(true);
});

it.each(['synchronous', 'asynchronous'] as const)('waits for the baseline export even when another writer fails %s', async (failureKind) => {
  const failure = new Error('DURABLE_STOP_FAILED');
  let releaseExport!: () => void;
  const exportStopped = new Promise<void>((resolve) => {
    releaseExport = resolve;
  });
  const input = owners({
    durableStop: () => {
      if (failureKind === 'synchronous') throw failure;
      return Promise.reject(failure);
    },
    humanExportStop: () => exportStopped,
  });
  const lifecycle = createCoreStackLifecycle(input as never);
  let settled = false;
  const stopping = lifecycle
    .stopBackgroundWork()
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(input.humanReadableExport.stop).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
  } finally {
    releaseExport();
  }
  await expect(stopping).resolves.toMatchObject({ errors: [failure] });
});

it('keeps baseline children alive until all writers drain and retries a failed retirement', async () => {
  const failure = new Error('EXPORT_STOP_FAILED');
  const humanExportStop = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
  const input = owners({ humanExportStop });
  const lifecycle = createCoreStackLifecycle(input as never);
  await expect(lifecycle.closeForDatabaseReplacement()).rejects.toMatchObject({ errors: [failure] });
  expect(input.context.close).not.toHaveBeenCalled();
  expect(input.officeParsePool.close).not.toHaveBeenCalled();
  await expect(lifecycle.closeForDatabaseReplacement()).resolves.toBeUndefined();
  expect(humanExportStop).toHaveBeenCalledTimes(2);
  expect(input.context.close).toHaveBeenCalledOnce();
});

it.each(['synchronous', 'asynchronous'] as const)('settles every Windows writer and retries only the failed writer after a %s failure', async (failureKind) => {
  const failure = new Error(`DURABLE_STOP_${failureKind.toUpperCase()}_FAILED`);
  let settlePortable!: () => void;
  const portableStop = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        settlePortable = resolve;
      }),
  );
  const durableStop = vi
    .fn()
    .mockImplementationOnce(() => {
      if (failureKind === 'synchronous') throw failure;
      return Promise.reject(failure);
    })
    .mockResolvedValue(undefined);
  const input = owners({ durableStop, portableStop });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);

  const stopping = lifecycle.stopBackgroundWork().catch((error: unknown) => error);
  await Promise.resolve();
  settlePortable();
  await expect(stopping).resolves.toMatchObject({
    receipt: { phase: 'WRITERS_UNSETTLED', writersSettled: false, failures: [failure] },
  });
  await expect(lifecycle.stopBackgroundWork()).resolves.toBeUndefined();
  expect(durableStop).toHaveBeenCalledTimes(2);
  expect(portableStop).toHaveBeenCalledOnce();
});

it('holds Windows database retirement until the human-readable export writer drains', async () => {
  let releaseHumanExport!: () => void;
  const input = owners({
    humanExportStop: () =>
      new Promise<void>((resolve) => {
        releaseHumanExport = resolve;
      }),
  });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);

  const retiring = retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  await vi.waitFor(() => expect(input.humanReadableExport.stop).toHaveBeenCalledOnce());
  expect(input.database.drainWriteAheadLogCheckpoint).not.toHaveBeenCalled();
  expect(input.database.closeRetiredWriteAheadLog).not.toHaveBeenCalled();

  releaseHumanExport();
  await expect(retiring).resolves.toMatchObject({
    phase: 'COMPLETE',
    writersSettled: true,
    databaseClosed: true,
    serializationSafe: true,
  });
  expect(input.database.drainWriteAheadLogCheckpoint).toHaveBeenCalledOnce();
  expect(input.database.closeRetiredWriteAheadLog).toHaveBeenCalledOnce();
});

it.each(['officeClose', 'cliClose'] as const)('does not drain or close the database while Windows %s is unsettled', async (owner) => {
  const childFailure = new Error('CHILD_STILL_LIVE');
  const childClose = vi.fn().mockRejectedValueOnce(childFailure).mockResolvedValue(undefined);
  const input = owners({ [owner]: childClose });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);

  const first = await retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  expect(first).toMatchObject({
    phase: 'CHILDREN_UNSETTLED',
    childProcessesSettled: false,
    databaseCloseSafe: false,
    databaseClosed: false,
    serializationSafe: false,
    failures: [childFailure],
  });
  expect(input.database.drainWriteAheadLogCheckpoint).not.toHaveBeenCalled();
  expect(input.database.closeRetiredWriteAheadLog).not.toHaveBeenCalled();

  const second = await retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  expect(second).toMatchObject({ phase: 'COMPLETE', databaseClosed: true, serializationSafe: true });
  expect(childClose).toHaveBeenCalledTimes(2);
  expect(input.context.close).toHaveBeenCalledOnce();
  expect(input.database.drainWriteAheadLogCheckpoint).toHaveBeenCalledOnce();
  expect(input.database.closeRetiredWriteAheadLog).toHaveBeenCalledOnce();
});

it('retains exact Office cleanup ownership without closing the database', async () => {
  const profileFailure = new Error('OFFICE_PROFILE_DELETE_FAILED');
  const cleanupFailure = new OfficeWorkerRetirementFailure({
    processesSettled: true,
    artifactsClean: false,
    outstandingArtifacts: [],
    failures: [profileFailure],
  });
  const input = owners({ officeClose: vi.fn().mockRejectedValueOnce(cleanupFailure).mockResolvedValue(undefined) });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);

  const first = await retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  expect(first).toMatchObject({
    phase: 'OWNER_CLEANUP_PENDING',
    childProcessesSettled: true,
    ownerArtifactsClean: false,
    databaseCloseSafe: false,
    databaseClosed: false,
    closedWriteAheadLog: null,
    serializationSafe: false,
    failures: [cleanupFailure],
  });
  expect(input.database.drainWriteAheadLogCheckpoint).toHaveBeenCalledOnce();
  expect(input.database.closeRetiredWriteAheadLog).not.toHaveBeenCalled();

  const second = await retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  expect(second).toMatchObject({ phase: 'COMPLETE', databaseClosed: true, serializationSafe: true });
  expect(input.officeParsePool.close).toHaveBeenCalledTimes(2);
  expect(input.database.drainWriteAheadLogCheckpoint).toHaveBeenCalledOnce();
  expect(input.database.closeRetiredWriteAheadLog).toHaveBeenCalledOnce();
});

it('reports a checkpoint failure only after every writer and child has settled', async () => {
  const checkpointFailure = new Error('CHECKPOINT_DRAIN_FAILED');
  const input = owners({
    database: databaseOwner(vi.fn().mockRejectedValueOnce(checkpointFailure).mockResolvedValue(undefined)),
  });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);

  const receipt = await retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  expect(receipt).toMatchObject({
    phase: 'CHECKPOINT_DRAIN_FAILED',
    ownerGraphClosed: true,
    databaseCloseSafe: true,
    databaseClosed: true,
    closedWriteAheadLog: { checkpointOutcome: 'QUIESCED' },
    serializationSafe: true,
    failures: [checkpointFailure],
  });
  expect(input.context.close).toHaveBeenCalledOnce();
  expect(input.officeParsePool.close).toHaveBeenCalledOnce();
});

it('fails closed when database close settles without a closed-WAL receipt', async () => {
  const closeFailure = new Error('CLOSED_WAL_RECEIPT_FAILED');
  const database = databaseOwner();
  database.closeRetiredWriteAheadLog.mockImplementationOnce(function (this: { isOpen: boolean }) {
    this.isOpen = false;
    throw closeFailure;
  });
  const input = owners({ database });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);

  const receipt = await retireWindowsCoreStackDatabase(lifecycle, input.database as never);
  expect(receipt).toMatchObject({
    phase: 'COMPLETE',
    ownerGraphClosed: true,
    databaseClosed: true,
    closedWriteAheadLog: null,
    serializationSafe: false,
  });
  expect(receipt.failures).toEqual([closeFailure, expect.objectContaining({ message: 'WINDOWS_CLOSED_WAL_RECEIPT_MISSING' })]);
  expect(windowsDatabaseReplacementDisposition(receipt)).toBe('FAIL_CLOSED');
});

it('publishes the lifecycle-owned Windows replacement disposition', () => {
  expect(
    windowsDatabaseReplacementDisposition({
      phase: 'COMPLETE',
      writersSettled: true,
      childProcessesSettled: true,
      ownerArtifactsClean: true,
      checkpointDrained: true,
      databaseCloseSafe: true,
      ownerGraphClosed: true,
      databaseClosed: true,
      closedWriteAheadLog: closedWriteAheadLog('DRAINED'),
      serializationSafe: true,
      failures: [],
    }),
  ).toBe('PUBLISH_CANDIDATE');
  expect(
    windowsDatabaseReplacementDisposition({
      phase: 'CHECKPOINT_DRAIN_FAILED',
      writersSettled: true,
      childProcessesSettled: true,
      ownerArtifactsClean: true,
      checkpointDrained: false,
      databaseCloseSafe: true,
      ownerGraphClosed: true,
      databaseClosed: true,
      closedWriteAheadLog: closedWriteAheadLog('QUIESCED'),
      serializationSafe: true,
      failures: [new Error('CHECKPOINT_DRAIN_FAILED')],
    }),
  ).toBe('REOPEN_UNCHANGED_DATABASE');
  expect(
    windowsDatabaseReplacementDisposition({
      phase: 'OWNER_CLEANUP_PENDING',
      writersSettled: true,
      childProcessesSettled: true,
      ownerArtifactsClean: false,
      checkpointDrained: true,
      databaseCloseSafe: false,
      ownerGraphClosed: false,
      databaseClosed: false,
      closedWriteAheadLog: null,
      serializationSafe: false,
      failures: [new Error('OWNER_CLEANUP_PENDING')],
    }),
  ).toBe('FAIL_CLOSED');
  expect(
    windowsDatabaseReplacementDisposition({
      phase: 'CHECKPOINT_DRAIN_FAILED',
      writersSettled: true,
      childProcessesSettled: true,
      ownerArtifactsClean: false,
      checkpointDrained: false,
      databaseCloseSafe: false,
      ownerGraphClosed: false,
      databaseClosed: true,
      closedWriteAheadLog: closedWriteAheadLog('QUIESCED'),
      serializationSafe: false,
      failures: [new Error('OWNER_CLEANUP_PENDING')],
    }),
  ).toBe('FAIL_CLOSED');
});

it('returns the same in-flight Windows retirement attempt to concurrent callers', async () => {
  let settleContext!: () => void;
  const input = owners({
    contextClose: () =>
      new Promise<void>((resolve) => {
        settleContext = resolve;
      }),
  });
  const lifecycle = createWindowsCoreStackLifecycle(input as never);
  await lifecycle.stopBackgroundWork();

  const first = lifecycle.closeForDatabaseReplacement();
  const second = lifecycle.closeForDatabaseReplacement();
  expect(second).toBe(first);
  await Promise.resolve();
  settleContext();
  await expect(first).resolves.toBeUndefined();
});

it('uses a typed receipt rather than an error-shape crawler', () => {
  const failure = new WindowsCoreStackRetirementFailure({
    phase: 'WRITERS_UNSETTLED',
    writersSettled: false,
    childProcessesSettled: false,
    ownerArtifactsClean: false,
    checkpointDrained: false,
    databaseCloseSafe: false,
    ownerGraphClosed: false,
    failures: [new Error('STOP_FAILED')],
  });
  expect(failure.code).toBe('WINDOWS_CORE_STACK_RETIREMENT_FAILED');
  expect(failure.receipt.phase).toBe('WRITERS_UNSETTLED');
});
