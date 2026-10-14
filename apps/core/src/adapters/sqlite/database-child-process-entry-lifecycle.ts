import { cleanupAndRethrow } from '../../support/resource-cleanup.js';

export const DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS = 5_000;

interface ProgressWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export class DatabaseChildParentDisconnected extends Error {
  override readonly name = 'DatabaseChildParentDisconnected';

  constructor() {
    super('SQLITE_CHILD_PARENT_DISCONNECTED');
  }
}

export function closeDatabaseChildResourceAfterFailure(resource: { readonly close: () => void }, primary: unknown): never {
  cleanupAndRethrow(primary, 'SQLite child operation and database close both failed', [() => resource.close()]);
}

/**
 * Owns bounded/coalesced progress and parent-disconnect cleanup. The entrypoint
 * closes its database in its finalizer; only the deadline may force a stuck
 * native operation to exit before that cleanup can return.
 */
export function createDatabaseChildProcessIpcLifecycle(channel: NodeJS.Process = process): {
  readonly assertParentConnected: () => void;
  readonly sendProgress: (message: unknown) => void;
  readonly complete: (message: unknown) => Promise<void>;
  readonly close: () => void;
} {
  let closed = false;
  let terminal: 'OPEN' | 'PENDING' | 'COMPLETED' = 'OPEN';
  let disconnectDeadline: NodeJS.Timeout | undefined;
  let progressInFlight = false;
  let pendingProgress: unknown | undefined;
  let sendFailure: Error | undefined;
  const send = channel.send?.bind(channel);
  const progressWaiters = new Set<ProgressWaiter>();

  const normalizeSendFailure = (error: unknown): Error => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (!channel.connected || code === 'EPIPE' || code === 'ERR_IPC_CHANNEL_CLOSED') return new DatabaseChildParentDisconnected();
    return error instanceof Error ? error : new Error(String(error));
  };

  const settleProgressWaiters = (): void => {
    if (progressInFlight || pendingProgress !== undefined) return;
    for (const waiter of progressWaiters) {
      progressWaiters.delete(waiter);
      if (sendFailure === undefined) waiter.resolve();
      else waiter.reject(sendFailure);
    }
  };
  const fail = (error: Error): void => {
    sendFailure ??= error;
    pendingProgress = undefined;
    channel.exitCode = 70;
    settleProgressWaiters();
  };
  const parentDisconnected = (): void => {
    channel.removeListener('disconnect', parentDisconnected);
    fail(new DatabaseChildParentDisconnected());
    disconnectDeadline ??= setTimeout(() => channel.exit(70), DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS);
    disconnectDeadline.unref();
  };
  channel.once('disconnect', parentDisconnected);
  if (!channel.connected) parentDisconnected();

  const assertParentConnected = (): void => {
    if (closed || sendFailure !== undefined || send === undefined || !channel.connected) {
      throw sendFailure ?? new DatabaseChildParentDisconnected();
    }
  };
  const dispatchProgress = (): void => {
    if (progressInFlight || pendingProgress === undefined) return;
    assertParentConnected();
    const message = pendingProgress;
    pendingProgress = undefined;
    progressInFlight = true;
    try {
      send!(message, (error) => {
        progressInFlight = false;
        if (error !== null) fail(normalizeSendFailure(error));
        if (sendFailure === undefined && pendingProgress !== undefined) dispatchProgress();
        settleProgressWaiters();
      });
    } catch (error) {
      progressInFlight = false;
      fail(normalizeSendFailure(error));
      settleProgressWaiters();
    }
  };
  const waitForProgressDrain = (): Promise<void> => {
    if (!progressInFlight && pendingProgress === undefined) {
      if (sendFailure !== undefined) return Promise.reject(sendFailure);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      progressWaiters.add({ resolve, reject });
    });
  };
  const complete = async (message: unknown): Promise<void> => {
    if (terminal !== 'OPEN') throw new Error('SQLITE_CHILD_TERMINAL_DUPLICATE');
    terminal = 'PENDING';
    await waitForProgressDrain();
    assertParentConnected();
    await new Promise<void>((resolve, reject) => {
      try {
        send!(message, (error) => {
          if (error !== null) {
            const failure = normalizeSendFailure(error);
            fail(failure);
            reject(failure);
            return;
          }
          terminal = 'COMPLETED';
          channel.removeListener('disconnect', parentDisconnected);
          if (channel.connected) channel.disconnect?.();
          resolve();
        });
      } catch (error) {
        const failure = normalizeSendFailure(error);
        fail(failure);
        reject(failure);
      }
    });
  };

  return {
    assertParentConnected,
    sendProgress: (message) => {
      assertParentConnected();
      pendingProgress = message;
      dispatchProgress();
    },
    complete,
    close: () => {
      if (closed) return;
      closed = true;
      pendingProgress = undefined;
      sendFailure ??= new Error('SQLITE_CHILD_IPC_CLOSED');
      channel.removeListener('disconnect', parentDisconnected);
      if (disconnectDeadline !== undefined) clearTimeout(disconnectDeadline);
      settleProgressWaiters();
    },
  };
}
