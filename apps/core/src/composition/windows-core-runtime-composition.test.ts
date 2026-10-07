import { expect, it, vi } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { CoreStack } from './core-stack.js';
import { windowsDatabasePhysicalFiles } from './database-switch-platform-policy.js';
import type { CoreRuntimeCompositionInput } from './running-core-lifecycle.js';
import { WebSessionBootstrap } from './web-session-bootstrap.js';
import { requireWindowsRunningCoreShutdown, WindowsCoreRuntimeComposition } from './windows-core-runtime-composition.js';

function windowsOwner(queueServiceRestart?: () => void): {
  readonly owner: WindowsCoreRuntimeComposition;
  readonly stack: CoreStack;
  readonly release: ReturnType<typeof vi.fn>;
} {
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
  const stack = {
    db: database,
    stopBackgroundWork: vi.fn(async () => undefined),
    closeForDatabaseReplacement: vi.fn(async () => undefined),
  } as unknown as CoreStack;
  const release = vi.fn();
  const input: CoreRuntimeCompositionInput = {
    backupDeps: {
      dataDir: 'data',
      dbPath: 'data/sapilume.db',
      credentials: new InMemorySecureCredentialStore(),
      installationId: 'installation',
      migrationsDir: 'migrations',
      sqliteBusyTimeoutMs: 1,
      physicalFiles: windowsDatabasePhysicalFiles,
    },
    live: { stack },
    buildStack: () => stack,
    rewireServerStack: vi.fn(),
    prepareLiveStackPublication: vi.fn(() => vi.fn()),
    sessionBootstrap: new WebSessionBootstrap('bootstrap', 1_000),
    migrationsDir: 'migrations',
    installationId: 'installation',
    activeControlCenterPort: () => 43119,
    durableWorkPollIntervalMs: 1,
    admissionGate: new ApplicationAdmissionGate(false),
    clearPublishedRuntime: vi.fn(),
    serialization: { release },
    queueServiceRestart,
  };
  return { owner: new WindowsCoreRuntimeComposition(input), stack, release };
}

function retiredClose(stack: CoreStack): ReturnType<typeof vi.fn> {
  return (stack.db as never as { closeRetiredWriteAheadLog: ReturnType<typeof vi.fn> }).closeRetiredWriteAheadLog;
}

it('routes an early fail-closed request through the typed Windows shutdown port and one retirement owner', async () => {
  const { owner, stack, release } = windowsOwner();
  const serverClose = vi.fn(async () => undefined);
  const watcherClose = vi.fn(async () => undefined);
  owner.attachIngress({ server: { close: serverClose }, watcher: { close: watcherClose } });
  owner.scheduleGracefulExit();

  const core = owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' });
  await expect(requireWindowsRunningCoreShutdown(core).closed).resolves.toBeUndefined();

  expect(serverClose).toHaveBeenCalledOnce();
  expect(watcherClose).toHaveBeenCalledOnce();
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('queues the owned task before portable restore retirement and only once per accepted response', async () => {
  const events: string[] = [];
  const { owner, release } = windowsOwner(() => events.push('queue'));
  owner.attachIngress({
    server: {
      close: async () => {
        events.push('close-server');
      },
    },
    watcher: { close: async () => undefined },
  });
  const shutdown = requireWindowsRunningCoreShutdown(owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' }));

  owner.schedulePortableRestoreRestart();
  await expect(shutdown.closed).resolves.toBeUndefined();
  expect(events[0]).toBe('queue');
  expect(events).toContain('close-server');
  expect(release).toHaveBeenCalledOnce();
});

it('rejects graceful shutdown after its bounded close attempts remain fail-closed', async () => {
  const { owner, stack, release } = windowsOwner();
  const firstFailure = new Error('FIRST_SERVER_CLOSE_FAILED');
  const terminalFailure = new Error('TERMINAL_SERVER_CLOSE_FAILED');
  const serverClose = vi.fn().mockRejectedValueOnce(firstFailure).mockRejectedValueOnce(terminalFailure);
  const watcherClose = vi.fn(async () => undefined);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    owner.attachIngress({ server: { close: serverClose }, watcher: { close: watcherClose } });
    const shutdown = requireWindowsRunningCoreShutdown(owner.running({ url: 'http://localhost/', port: 43119, dataDir: 'data' }));

    shutdown.requestShutdown();
    shutdown.requestShutdown();
    const outcome = await Promise.race([
      shutdown.closed.then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ readonly kind: 'pending' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'pending' }), 100);
      }),
    ]);
    shutdown.requestShutdown();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(outcome).toMatchObject({ kind: 'rejected', error: { errors: [terminalFailure] } });
    expect(serverClose).toHaveBeenCalledTimes(2);
    expect(watcherClose).toHaveBeenCalledOnce();
    expect(retiredClose(stack)).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledOnce();
  } finally {
    clearTimeout(timer);
    stderr.mockRestore();
  }
});

it('never retires the database or releases serialization after failed-listen ingress cleanup is unsettled', async () => {
  const { owner, stack, release } = windowsOwner();
  const ingressFailure = new Error('INGRESS_CLOSE_FAILED');
  await expect(
    owner.closeFailedIngress({
      server: { close: vi.fn().mockRejectedValue(ingressFailure) },
      watcher: { close: vi.fn(async () => undefined) },
    }),
  ).rejects.toMatchObject({ errors: [ingressFailure] });

  const retirement = await owner.retireStartupFailure();
  expect(retirement.credentialCleanupSafe).toBe(false);
  expect(retiredClose(stack)).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
});

it('uses the canonical unattached-startup retirement before an ingress owner exists', async () => {
  const { owner, stack, release } = windowsOwner();

  await expect(owner.retireStartupFailure()).resolves.toEqual({ failures: [], credentialCleanupSafe: true });

  expect(stack.closeForDatabaseReplacement).toHaveBeenCalledOnce();
  expect(retiredClose(stack)).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});
