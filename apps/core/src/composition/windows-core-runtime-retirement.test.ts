import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseIntegrityChildUnreapedError } from '../adapters/sqlite/database-integrity.js';
import { requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import { windowsSqliteFileSetPaths } from '../adapters/sqlite/windows-sqlite-physical-files.js';
import type { CoreStack } from './core-stack.js';
import { WindowsCoreRuntimeRetirement } from './windows-core-runtime-retirement.js';
import { retireWindowsCoreStackDatabase, WindowsCoreStackRetirementFailure } from './windows-core-stack-lifecycle.js';
import { cleanupRetiredWindowsDatabaseArtifact } from './windows-database-switch.js';

function stackOwner(closeForDatabaseReplacement = vi.fn(async () => undefined)): CoreStack {
  const closedWriteAheadLog = {
    kind: 'WINDOWS_SQLITE_CLOSED_WAL' as const,
    checkpointOutcome: 'DRAINED' as const,
    databasePath: 'data/sapilume.db',
    writeGeneration: 1n,
    checkpointedWriteGeneration: 1n,
    physicalFiles: [{ path: 'data/sapilume.db', device: 1n, inode: 1n, bytes: 1n }],
  };
  const database = {
    isOpen: true,
    enableAutomaticWriteAheadLogCheckpoints: vi.fn(),
    waitForWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    waitForActiveWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    drainWriteAheadLogCheckpoint: vi.fn(async () => undefined),
    close: vi.fn(function (this: { isOpen: boolean }) {
      this.isOpen = false;
    }),
    closeRetiredWriteAheadLog: vi.fn(function (this: { isOpen: boolean }) {
      this.isOpen = false;
      return closedWriteAheadLog;
    }),
  };
  return {
    db: database,
    stopBackgroundWork: vi.fn(async () => undefined),
    closeForDatabaseReplacement,
  } as unknown as CoreStack;
}

function retiredClose(stack: CoreStack): ReturnType<typeof vi.fn> {
  return (stack.db as never as { closeRetiredWriteAheadLog: ReturnType<typeof vi.fn> }).closeRetiredWriteAheadLog;
}

it('retains reader proof separately from a closed database and never releases serialization early', async () => {
  const stack = stackOwner();
  const releaseSerialization = vi.fn();
  const cleanup = vi.fn();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: { close: vi.fn(async () => undefined) },
    watcher: { close: vi.fn(async () => undefined) },
    currentStack: () => stack,
    cleanupRetiredDatabaseArtifact: cleanup,
    releaseSerialization,
  });
  let settle!: () => void;
  const reader = new DatabaseIntegrityChildUnreapedError(
    'staging.db',
    7332,
    new Promise<void>((resolve) => {
      settle = resolve;
    }),
  );
  retirement.retainDatabaseChild(reader);
  retirement.retainDatabaseChild(reader);
  retirement.retainRetiredDatabaseArtifact('live.db.pre-restore-committed');
  await expect(retirement.close()).rejects.toMatchObject({ errors: [reader] });
  expect(stack.db.isOpen).toBe(false);
  expect(retirement.state().terminalSafe).toBe(false);
  expect(cleanup).not.toHaveBeenCalled();
  expect(releaseSerialization).not.toHaveBeenCalled();
  settle();
  await reader.settlement;
  await retirement.close();
  await retirement.close();
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(releaseSerialization).toHaveBeenCalledOnce();
});

it('uses the original closed-WAL receipt and retires an unattached staging database before releasing serialization', async () => {
  const old = stackOwner();
  const staging = stackOwner();
  const receipt = await retireWindowsCoreStackDatabase(old, requireWindowsSqliteCheckpointPort(old.db));
  expect(receipt.serializationSafe).toBe(true);
  const releaseSerialization = vi.fn();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: { close: vi.fn(async () => undefined) },
    watcher: { close: vi.fn(async () => undefined) },
    currentStack: () => old,
    cleanupRetiredDatabaseArtifact: vi.fn(),
    releaseSerialization,
  });
  retirement.retainTarget(old, receipt);
  retirement.retainUnattachedDatabase(staging.db);
  await retirement.close();
  expect(retiredClose(old)).toHaveBeenCalledOnce();
  expect(retiredClose(staging)).toHaveBeenCalledOnce();
  expect(releaseSerialization).toHaveBeenCalledOnce();
});

it('never retires a database or releases serialization while ingress is unsettled', async () => {
  const serverFailure = new Error('SERVER_CLOSE_FAILED');
  const serverClose = vi.fn().mockRejectedValueOnce(serverFailure).mockResolvedValue(undefined);
  const watcherClose = vi.fn(async () => undefined);
  const stack = stackOwner();
  const releaseSerialization = vi.fn();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: { close: serverClose },
    watcher: { close: watcherClose },
    currentStack: () => stack,
    cleanupRetiredDatabaseArtifact: vi.fn(),
    releaseSerialization,
  });

  await expect(retirement.close()).rejects.toMatchObject({ errors: [serverFailure] });
  expect(stack.stopBackgroundWork).not.toHaveBeenCalled();
  expect(stack.closeForDatabaseReplacement).not.toHaveBeenCalled();
  expect(retiredClose(stack)).not.toHaveBeenCalled();
  expect(releaseSerialization).not.toHaveBeenCalled();
  expect(retirement.state()).toMatchObject({ serverClosed: false, watcherClosed: true, terminalSafe: false });

  await expect(retirement.close()).resolves.toBeUndefined();
  expect(serverClose).toHaveBeenCalledTimes(2);
  expect(watcherClose).toHaveBeenCalledOnce();
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(releaseSerialization).toHaveBeenCalledOnce();
  expect(retirement.state().terminalSafe).toBe(true);
});

it('retains an owner-cleanup target until its exact owner settles', async () => {
  const cleanupFailure = new Error('OFFICE_PROFILE_DELETE_FAILED');
  const closeForDatabaseReplacement = vi
    .fn()
    .mockRejectedValueOnce(
      new WindowsCoreStackRetirementFailure({
        phase: 'OWNER_CLEANUP_PENDING',
        writersSettled: true,
        childProcessesSettled: true,
        ownerArtifactsClean: false,
        checkpointDrained: true,
        databaseCloseSafe: false,
        ownerGraphClosed: false,
        failures: [cleanupFailure],
      }),
    )
    .mockResolvedValue(undefined);
  const stack = stackOwner(closeForDatabaseReplacement);
  const releaseSerialization = vi.fn();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: { close: vi.fn(async () => undefined) },
    watcher: { close: vi.fn(async () => undefined) },
    currentStack: () => stack,
    cleanupRetiredDatabaseArtifact: vi.fn(),
    releaseSerialization,
  });

  await expect(retirement.close()).rejects.toMatchObject({ errors: [cleanupFailure] });
  expect(retiredClose(stack)).not.toHaveBeenCalled();
  expect(releaseSerialization).not.toHaveBeenCalled();
  expect(retirement.state()).toMatchObject({ ownerTargetsSettled: false, terminalSafe: false });

  await expect(retirement.close()).resolves.toBeUndefined();
  expect(closeForDatabaseReplacement).toHaveBeenCalledTimes(2);
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(releaseSerialization).toHaveBeenCalledOnce();
  expect(retirement.state().terminalSafe).toBe(true);
});

it('retires both the live stack and every restore-transferred target before releasing serialization', async () => {
  const live = stackOwner();
  const pending = stackOwner();
  const releaseSerialization = vi.fn();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: { close: vi.fn(async () => undefined) },
    watcher: { close: vi.fn(async () => undefined) },
    currentStack: () => live,
    cleanupRetiredDatabaseArtifact: vi.fn(),
    releaseSerialization,
  });
  retirement.retainTarget(pending);

  await retirement.close();
  expect(retiredClose(live)).toHaveBeenCalledOnce();
  expect(retiredClose(pending)).toHaveBeenCalledOnce();
  expect(releaseSerialization).toHaveBeenCalledOnce();
});

it('cleans every retained committed database artifact before releasing serialization', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-retired-database-'));
  try {
    const artifact = join(directory, 'sapilume.db.pre-restore-committed');
    for (const path of windowsSqliteFileSetPaths(artifact)) writeFileSync(path, path === artifact ? 'main' : path);
    const releaseSerialization = vi.fn();
    const stack = stackOwner();
    const retirement = new WindowsCoreRuntimeRetirement({
      clearRuntime: vi.fn(),
      server: { close: vi.fn(async () => undefined) },
      watcher: { close: vi.fn(async () => undefined) },
      currentStack: () => stack,
      cleanupRetiredDatabaseArtifact: cleanupRetiredWindowsDatabaseArtifact,
      releaseSerialization,
    });
    retirement.retainRetiredDatabaseArtifact(artifact);
    expect(retirement.state()).toMatchObject({ retiredArtifactsClean: false, terminalSafe: false });
    await retirement.close();
    for (const path of windowsSqliteFileSetPaths(artifact)) expect(existsSync(path)).toBe(false);
    expect(retirement.state()).toMatchObject({ retiredArtifactsClean: true, terminalSafe: true });
    expect(releaseSerialization).toHaveBeenCalledOnce();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('retains a failed artifact cleanup receipt and retries only that phase', async () => {
  const stack = stackOwner();
  const cleanupFailure = new Error('COMMITTED_ARTIFACT_LOCKED');
  const cleanup = vi.fn().mockImplementationOnce(() => {
    throw cleanupFailure;
  });
  const releaseSerialization = vi.fn();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: { close: vi.fn(async () => undefined) },
    watcher: { close: vi.fn(async () => undefined) },
    currentStack: () => stack,
    cleanupRetiredDatabaseArtifact: cleanup,
    releaseSerialization,
  });
  retirement.retainRetiredDatabaseArtifact('C:\\data\\sapilume.db.pre-restore-committed');

  await expect(retirement.close()).rejects.toThrow('WINDOWS_CORE_RUNTIME_RETIREMENT_FAILED');
  expect(retirement.state()).toMatchObject({ ownerTargetsSettled: true, retiredArtifactsClean: false, terminalSafe: false });
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(releaseSerialization).not.toHaveBeenCalled();

  await expect(retirement.close()).resolves.toBeUndefined();
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(releaseSerialization).toHaveBeenCalledOnce();
});

it('shares one in-flight root retirement attempt', async () => {
  let settleServer!: () => void;
  const stack = stackOwner();
  const retirement = new WindowsCoreRuntimeRetirement({
    clearRuntime: vi.fn(),
    server: {
      close: () =>
        new Promise<void>((resolve) => {
          settleServer = resolve;
        }),
    },
    watcher: { close: vi.fn(async () => undefined) },
    currentStack: () => stack,
    cleanupRetiredDatabaseArtifact: vi.fn(),
    releaseSerialization: vi.fn(),
  });

  const first = retirement.close();
  const second = retirement.close();
  expect(second).toBe(first);
  settleServer();
  await first;
});
