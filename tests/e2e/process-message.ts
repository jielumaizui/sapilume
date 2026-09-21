import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { type AddressInfo, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { TestProcessResourceOwner } from '../../apps/core/src/test-support/test-process-resource-owner.js';

const PROCESS_MESSAGE_DEADLINE_MS = 30_000;
const COOPERATIVE_SHUTDOWN_DEADLINE_MS = 2_000;
const CLEANUP_STEP_DEADLINE_MS = 30_000;

export interface ProcessMessage {
  type: string;
  canonicalUrl?: string;
  dataDir?: string;
  runtimeRoot?: string;
  url?: string;
  cognitionCount?: number;
  sourceId?: string | null;
  sourceIds?: string[];
  contentBytes?: number;
  pid?: number;
  port?: number;
  error?: { code?: string; message: string };
}

export function freePort(): Promise<number> {
  const server = createTcpServer();
  let port = 0;
  return runE2EWithCleanup('free loopback port', async () => {
    port = await listenOnLoopback(server);
  }, [() => closeLoopbackServer(server)]).then(() => port);
}

export function listenOnLoopback(server: TcpServer, port = 0): Promise<number> {
  return new Promise((resolvePort, rejectListen) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        rejectListen(new Error('E2E_LOOPBACK_LISTENER_ADDRESS_INVALID'));
        return;
      }
      resolvePort((address as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export function closeLoopbackServer(server: TcpServer | null): Promise<void> {
  if (server === null || !server.listening) return Promise.resolve();
  return new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
  });
}

function requireDeadline(deadlineMilliseconds: number): void {
  if (!Number.isSafeInteger(deadlineMilliseconds) || deadlineMilliseconds < 1) {
    throw new Error('E2E_PROCESS_DEADLINE_INVALID');
  }
}

export function waitForProcessMessage(
  child: ChildProcess,
  expectedType: string,
  forbiddenTypes: readonly string[] = [],
  deadlineMilliseconds = PROCESS_MESSAGE_DEADLINE_MS,
): Promise<ProcessMessage> {
  requireDeadline(deadlineMilliseconds);
  return new Promise((resolveMessage, rejectMessage) => {
    let timeout: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (timeout !== null) clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      child.off('disconnect', onDisconnect);
    };
    const onMessage = (rawMessage: unknown) => {
      const message = rawMessage as ProcessMessage;
      if (message.type === 'fatal') {
        cleanup();
        rejectMessage(new Error(`${message.error?.code ?? 'E2E_COMMAND_FAILED'}: ${message.error?.message ?? 'unknown error'}`));
      } else if (forbiddenTypes.includes(message.type)) {
        cleanup();
        rejectMessage(new Error(`unexpected ${message.type} from command process`));
      } else if (message.type === expectedType) {
        cleanup();
        resolveMessage(message);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      rejectMessage(error);
    };
    const onExit = (code: number | null) => {
      cleanup();
      rejectMessage(new Error(`command process exited before ${expectedType}: ${code ?? 'signal'}`));
    };
    const onDisconnect = () => {
      cleanup();
      rejectMessage(new Error(`command process disconnected before ${expectedType}`));
    };
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
    child.once('disconnect', onDisconnect);
    timeout = setTimeout(() => {
      cleanup();
      rejectMessage(new Error(`E2E_PROCESS_MESSAGE_DEADLINE_EXCEEDED: ${expectedType} after ${deadlineMilliseconds} ms`));
    }, deadlineMilliseconds);
  });
}

export async function waitForLauncherOpen(child: ChildProcess): Promise<{ canonicalUrl: string; openedUrl: string }> {
  let adapterUrl: string | null = null;
  let invalidOpenAction = false;
  const onMessage = (rawMessage: unknown) => {
    const message = rawMessage as ProcessMessage;
    if (message.type !== 'browser-open') return;
    if (adapterUrl !== null || message.url === undefined) invalidOpenAction = true;
    else adapterUrl = message.url;
  };
  child.on('message', onMessage);
  let completed: ProcessMessage;
  try {
    completed = await waitForProcessMessage(child, 'launcher-done');
  } finally {
    child.off('message', onMessage);
  }
  if (invalidOpenAction) throw new Error('Fake OS adapter emitted an invalid or duplicate open action');
  if (adapterUrl === null || completed.canonicalUrl === undefined) {
    throw new Error('launcher completed without a Fake OS adapter open action');
  }
  return { canonicalUrl: completed.canonicalUrl, openedUrl: adapterUrl };
}

export function waitForProcessExit(child: ChildProcess, label: string, deadlineMilliseconds = PROCESS_MESSAGE_DEADLINE_MS): Promise<void> {
  requireDeadline(deadlineMilliseconds);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit, rejectExit) => {
    const timeout = setTimeout(() => {
      cleanup();
      rejectExit(new Error(`E2E_PROCESS_EXIT_DEADLINE_EXCEEDED: ${label} after ${deadlineMilliseconds} ms`));
    }, deadlineMilliseconds);
    const cleanup = () => {
      clearTimeout(timeout);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onError = (error: Error) => {
      cleanup();
      rejectExit(error);
    };
    const onExit = () => {
      cleanup();
      resolveExit();
    };
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export function spawnOwnedE2EProcess(owner: TestProcessResourceOwner, args: readonly string[], options: SpawnOptions): ChildProcess {
  const ownsProcessGroup = process.platform !== 'win32';
  return owner.trackChild(
    spawn(process.execPath, [...args], {
      ...options,
      detached: ownsProcessGroup,
    }),
    ownsProcessGroup,
  );
}

export async function shutdownCoreProcess(child: ChildProcess, deadlineMilliseconds = COOPERATIVE_SHUTDOWN_DEADLINE_MS): Promise<void> {
  const stopped = waitForProcessMessage(child, 'core-stopped', [], deadlineMilliseconds);
  void stopped.catch(() => undefined);
  child.send?.({ type: 'stop' });
  await stopped;
  await waitForProcessExit(child, 'Core cooperative shutdown', deadlineMilliseconds);
}

export async function shutdownCredentialBroker(child: ChildProcess | null, deadlineMilliseconds = COOPERATIVE_SHUTDOWN_DEADLINE_MS): Promise<void> {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitForProcessExit(child, 'credential broker cooperative shutdown', deadlineMilliseconds);
  void exited.catch(() => undefined);
  child.send?.({ type: 'shutdown' });
  await exited;
}

async function runCleanupStep(cleanup: () => void | Promise<void>, index: number, deadlineMilliseconds: number): Promise<void> {
  let timeout: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      Promise.resolve().then(cleanup),
      new Promise<never>((_, rejectTimeout) => {
        timeout = setTimeout(
          () => rejectTimeout(new Error(`E2E_CLEANUP_STEP_DEADLINE_EXCEEDED: step ${index + 1} after ${deadlineMilliseconds} ms`)),
          deadlineMilliseconds,
        );
      }),
    ]);
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}

export async function runE2ECleanup(
  label: string,
  cleanups: readonly (() => void | Promise<void>)[],
  stepDeadlineMilliseconds = CLEANUP_STEP_DEADLINE_MS,
): Promise<void> {
  requireDeadline(stepDeadlineMilliseconds);
  const failures: unknown[] = [];
  for (const [index, cleanup] of cleanups.entries()) {
    try {
      await runCleanupStep(cleanup, index, stepDeadlineMilliseconds);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${label} cleanup failed`);
  }
}

export async function runE2EWithCleanup(
  label: string,
  body: () => void | Promise<void>,
  cleanups: readonly (() => void | Promise<void>)[],
  stepDeadlineMilliseconds = CLEANUP_STEP_DEADLINE_MS,
): Promise<void> {
  let primaryFailure: unknown;
  let primaryFailed = false;
  try {
    await body();
  } catch (error) {
    primaryFailed = true;
    primaryFailure = error;
  }
  try {
    await runE2ECleanup(label, cleanups, stepDeadlineMilliseconds);
  } catch (cleanupFailure) {
    if (!primaryFailed) throw cleanupFailure;
    const cleanupFailures = cleanupFailure instanceof AggregateError ? cleanupFailure.errors : [cleanupFailure];
    throw new AggregateError([primaryFailure, ...cleanupFailures], `${label} body and cleanup failed`);
  }
  if (primaryFailed) throw primaryFailure;
}

export { TestProcessResourceOwner };
