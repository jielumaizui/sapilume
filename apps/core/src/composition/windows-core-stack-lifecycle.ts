import type { WindowsClosedWriteAheadLogReceipt, WindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database-contract.js';
import { isOfficeWorkerRetirementFailure } from '../modules/source-evidence/windows-office-worker-pool.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { CoreStackLifecycle } from './core-stack-lifecycle.js';
import type { PortableArchiveExportCoordinator } from './portable-archive-export.js';

interface AsyncClosable {
  close(): Promise<void>;
}

type RetirementPhase = 'WRITERS_UNSETTLED' | 'CHILDREN_UNSETTLED' | 'OWNER_CLEANUP_PENDING' | 'CHECKPOINT_DRAIN_FAILED' | 'COMPLETE';

interface WindowsCoreStackRetirementReceipt {
  readonly phase: RetirementPhase;
  readonly writersSettled: boolean;
  readonly childProcessesSettled: boolean;
  readonly ownerArtifactsClean: boolean;
  readonly checkpointDrained: boolean;
  readonly databaseCloseSafe: boolean;
  readonly ownerGraphClosed: boolean;
  readonly failures: readonly unknown[];
}

export interface WindowsDatabaseRetirementReceipt extends WindowsCoreStackRetirementReceipt {
  readonly databaseClosed: boolean;
  readonly closedWriteAheadLog: WindowsClosedWriteAheadLogReceipt | null;
  readonly serializationSafe: boolean;
}

export type WindowsDatabaseReplacementDisposition = 'PUBLISH_CANDIDATE' | 'REOPEN_UNCHANGED_DATABASE' | 'FAIL_CLOSED';

/** A failed final checkpoint may reopen the unchanged database, never publish a candidate. */
function canReopenUnchangedWindowsDatabase(receipt: WindowsDatabaseRetirementReceipt): boolean {
  return (
    receipt.phase === 'CHECKPOINT_DRAIN_FAILED' &&
    receipt.writersSettled &&
    receipt.childProcessesSettled &&
    receipt.ownerArtifactsClean &&
    receipt.ownerGraphClosed &&
    receipt.databaseClosed &&
    receipt.closedWriteAheadLog?.checkpointOutcome === 'QUIESCED'
  );
}

/** The lifecycle is the sole authority for the old-database handoff disposition. */
export function windowsDatabaseReplacementDisposition(receipt: WindowsDatabaseRetirementReceipt): WindowsDatabaseReplacementDisposition {
  if (receipt.phase === 'COMPLETE' && receipt.serializationSafe && receipt.closedWriteAheadLog?.checkpointOutcome === 'DRAINED') {
    return 'PUBLISH_CANDIDATE';
  }
  if (canReopenUnchangedWindowsDatabase(receipt)) return 'REOPEN_UNCHANGED_DATABASE';
  return 'FAIL_CLOSED';
}

export class WindowsCoreStackRetirementFailure extends AggregateError {
  readonly code = 'WINDOWS_CORE_STACK_RETIREMENT_FAILED';

  constructor(readonly receipt: WindowsCoreStackRetirementReceipt) {
    super(receipt.failures, `Windows Core stack retirement stopped at ${receipt.phase}`);
    this.name = 'WindowsCoreStackRetirementFailure';
  }
}

interface RetirableOwner {
  settled: boolean;
  readonly retire: () => Promise<void>;
}

interface ChildOwner {
  readonly kind: 'CONTEXT' | 'OFFICE' | 'CLI' | 'CAPABILITY';
  processesSettled: boolean;
  artifactsClean: boolean;
  readonly retire: () => Promise<void>;
}

function officeProcessesSettled(error: unknown): boolean {
  return isOfficeWorkerRetirementFailure(error) && error.processesSettled;
}

function phaseFor(input: {
  readonly writersSettled: boolean;
  readonly childProcessesSettled: boolean;
  readonly ownerArtifactsClean: boolean;
  readonly checkpointDrained: boolean;
}): RetirementPhase {
  if (!input.writersSettled) return 'WRITERS_UNSETTLED';
  if (!input.childProcessesSettled) return 'CHILDREN_UNSETTLED';
  if (!input.ownerArtifactsClean) return 'OWNER_CLEANUP_PENDING';
  if (!input.checkpointDrained) return 'CHECKPOINT_DRAIN_FAILED';
  return 'COMPLETE';
}

function completeReceipt(): WindowsCoreStackRetirementReceipt {
  return {
    phase: 'COMPLETE',
    writersSettled: true,
    childProcessesSettled: true,
    ownerArtifactsClean: true,
    checkpointDrained: true,
    databaseCloseSafe: true,
    ownerGraphClosed: true,
    failures: [],
  };
}

async function drainWindowsDatabaseCheckpoint(
  database: WindowsSqliteCheckpointPort,
): Promise<{ readonly drained: true } | { readonly drained: false; readonly failure: unknown }> {
  try {
    await database.drainWriteAheadLogCheckpoint();
    return { drained: true };
  } catch (failure) {
    return { drained: false, failure };
  }
}

/** Windows-only lifecycle. Shared/macOS lifecycle behavior remains in core-stack-lifecycle.ts. */
export function createWindowsCoreStackLifecycle(input: {
  readonly durableWorkRunner: DurableWorkRunner;
  readonly portableArchive: PortableArchiveExportCoordinator;
  readonly humanReadableExport: { stop(): Promise<void> };
  readonly context: AsyncClosable;
  readonly officeParsePool: AsyncClosable;
  readonly cliProcesses: AsyncClosable;
  readonly capabilityRuntime?: { quiesce(): Promise<void> };
  readonly database: WindowsSqliteCheckpointPort;
}): CoreStackLifecycle {
  const writers: RetirableOwner[] = [
    { settled: false, retire: () => input.durableWorkRunner.stop() },
    { settled: false, retire: () => input.portableArchive.stop() },
    { settled: false, retire: () => input.humanReadableExport.stop() },
  ];
  const children: ChildOwner[] = [
    { kind: 'CONTEXT', processesSettled: false, artifactsClean: false, retire: () => input.context.close() },
    { kind: 'OFFICE', processesSettled: false, artifactsClean: false, retire: () => input.officeParsePool.close() },
    { kind: 'CLI', processesSettled: false, artifactsClean: false, retire: () => input.cliProcesses.close() },
  ];
  if (input.capabilityRuntime !== undefined) {
    const runtime = input.capabilityRuntime;
    children.push({ kind: 'CAPABILITY', processesSettled: false, artifactsClean: false, retire: () => runtime.quiesce() });
  }
  let checkpoint: 'PENDING' | 'DRAINED' | 'FAILED' = 'PENDING';
  let checkpointFailure: unknown;
  let writerAttempt: Promise<void> | null = null;
  let retirementAttempt: Promise<void> | null = null;

  const receipt = (attemptFailures: readonly unknown[]): WindowsCoreStackRetirementReceipt => {
    const writersSettled = writers.every((owner) => owner.settled);
    const childProcessesSettled = children.every((owner) => owner.processesSettled);
    const ownerArtifactsClean = children.every((owner) => owner.artifactsClean);
    const checkpointDrained = checkpoint === 'DRAINED';
    const failures = checkpoint === 'FAILED' && checkpointFailure !== undefined ? [...attemptFailures, checkpointFailure] : [...attemptFailures];
    return {
      phase: phaseFor({ writersSettled, childProcessesSettled, ownerArtifactsClean, checkpointDrained }),
      writersSettled,
      childProcessesSettled,
      ownerArtifactsClean,
      checkpointDrained,
      databaseCloseSafe: writersSettled && childProcessesSettled && ownerArtifactsClean && checkpoint !== 'PENDING',
      ownerGraphClosed: writersSettled && childProcessesSettled && ownerArtifactsClean,
      failures,
    };
  };

  const stopWriters = async (): Promise<void> => {
    const unsettled = writers.filter((owner) => !owner.settled);
    const results = await Promise.allSettled(unsettled.map((owner) => Promise.resolve().then(owner.retire)));
    const failures: unknown[] = [];
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      if (result.status === 'fulfilled') unsettled[index]!.settled = true;
      else failures.push(result.reason);
    }
    if (failures.length > 0) throw new WindowsCoreStackRetirementFailure(receipt(failures));
  };

  const stopBackgroundWork = (): Promise<void> => {
    if (writerAttempt !== null) return writerAttempt;
    const attempt = stopWriters().finally(() => {
      if (writerAttempt === attempt) writerAttempt = null;
    });
    writerAttempt = attempt;
    return attempt;
  };

  const retireOwners = async (): Promise<void> => {
    if (writers.some((owner) => !owner.settled)) {
      throw new WindowsCoreStackRetirementFailure(receipt([new Error('CORE_BACKGROUND_WRITERS_UNSETTLED')]));
    }

    const pending = children.filter((owner) => !owner.artifactsClean);
    const results = await Promise.allSettled(pending.map((owner) => Promise.resolve().then(owner.retire)));
    const failures: unknown[] = [];
    for (let index = 0; index < results.length; index += 1) {
      const owner = pending[index]!;
      const result = results[index]!;
      if (result.status === 'fulfilled') {
        owner.processesSettled = true;
        owner.artifactsClean = true;
      } else {
        owner.processesSettled ||= owner.kind === 'OFFICE' && officeProcessesSettled(result.reason);
        failures.push(result.reason);
      }
    }
    if (children.some((owner) => !owner.processesSettled)) {
      throw new WindowsCoreStackRetirementFailure(receipt(failures));
    }

    if (checkpoint !== 'DRAINED' && input.database.isOpen) {
      const drain = await drainWindowsDatabaseCheckpoint(input.database);
      if (drain.drained) {
        checkpoint = 'DRAINED';
        checkpointFailure = undefined;
      } else {
        checkpoint = 'FAILED';
        checkpointFailure = drain.failure;
      }
    }

    const current = receipt(failures);
    if (current.phase !== 'COMPLETE') throw new WindowsCoreStackRetirementFailure(current);
  };

  const closeForDatabaseReplacement = (): Promise<void> => {
    if (retirementAttempt !== null) return retirementAttempt;
    const attempt = retireOwners().finally(() => {
      if (retirementAttempt === attempt) retirementAttempt = null;
    });
    retirementAttempt = attempt;
    return attempt;
  };

  return {
    startBackgroundWork: (intervalMs) => {
      for (const writer of writers) writer.settled = false;
      checkpoint = 'PENDING';
      checkpointFailure = undefined;
      input.database.enableAutomaticWriteAheadLogCheckpoints();
      input.durableWorkRunner.start(intervalMs, { initialPass: false });
      input.portableArchive.startMaintenance(intervalMs);
    },
    stopBackgroundWork,
    closeForDatabaseReplacement,
  };
}

function finalizeWindowsDatabaseRetirement(
  stackReceipt: WindowsCoreStackRetirementReceipt,
  database: WindowsSqliteCheckpointPort,
  previous?: WindowsDatabaseRetirementReceipt,
): WindowsDatabaseRetirementReceipt {
  const failures = [...stackReceipt.failures];
  let closedWriteAheadLog = previous?.closedWriteAheadLog ?? null;
  if (stackReceipt.databaseCloseSafe && database.isOpen) {
    try {
      closedWriteAheadLog = database.closeRetiredWriteAheadLog();
    } catch (error) {
      failures.push(error);
    }
  }
  const databaseClosed = !database.isOpen;
  if (databaseClosed && closedWriteAheadLog === null) failures.push(new Error('WINDOWS_CLOSED_WAL_RECEIPT_MISSING'));
  return {
    ...stackReceipt,
    failures,
    databaseClosed,
    closedWriteAheadLog,
    serializationSafe: stackReceipt.ownerGraphClosed && databaseClosed && closedWriteAheadLog !== null,
  };
}

/** The only owner that interprets Windows stack retirement and closes its database. */
export async function retireWindowsCoreStackDatabase(
  stack: CoreStackLifecycle,
  database: WindowsSqliteCheckpointPort,
  previous?: WindowsDatabaseRetirementReceipt,
): Promise<WindowsDatabaseRetirementReceipt> {
  let stackReceipt: WindowsCoreStackRetirementReceipt;
  if (previous?.ownerGraphClosed === true && previous.checkpointDrained) {
    stackReceipt = previous;
  } else {
    try {
      await stack.stopBackgroundWork();
      await stack.closeForDatabaseReplacement();
      stackReceipt = completeReceipt();
    } catch (error) {
      stackReceipt =
        error instanceof WindowsCoreStackRetirementFailure
          ? error.receipt
          : {
              phase: 'CHILDREN_UNSETTLED',
              writersSettled: false,
              childProcessesSettled: false,
              ownerArtifactsClean: false,
              checkpointDrained: false,
              databaseCloseSafe: false,
              ownerGraphClosed: false,
              failures: [error],
            };
    }
  }

  return finalizeWindowsDatabaseRetirement(stackReceipt, database, previous);
}

/** Canonical retirement for a Windows database before a stack owner exists. */
export async function retireUnattachedWindowsDatabase(
  database: WindowsSqliteCheckpointPort,
  previous?: WindowsDatabaseRetirementReceipt,
): Promise<WindowsDatabaseRetirementReceipt> {
  if (previous?.serializationSafe === true) return previous;
  const drain = await drainWindowsDatabaseCheckpoint(database);
  const checkpointDrained = drain.drained;
  const stackReceipt: WindowsCoreStackRetirementReceipt = {
    phase: checkpointDrained ? 'COMPLETE' : 'CHECKPOINT_DRAIN_FAILED',
    writersSettled: true,
    childProcessesSettled: true,
    ownerArtifactsClean: true,
    checkpointDrained,
    databaseCloseSafe: true,
    ownerGraphClosed: true,
    failures: drain.drained ? [] : [drain.failure],
  };
  return finalizeWindowsDatabaseRetirement(stackReceipt, database, previous);
}
