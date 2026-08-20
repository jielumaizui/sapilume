import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { TestProcessResourceOwner } from '../../apps/core/src/test-support/test-process-resource-owner.js';

export interface ProcessMessage {
  type: string;
  canonicalUrl?: string;
  dataDir?: string;
  runtimeRoot?: string;
  url?: string;
  cognitionCount?: number;
  sourceId?: string | null;
  contentBytes?: number;
  error?: { code?: string; message: string };
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createTcpServer();
    server.listen(0, '127.0.0.1', () => {
      const free = (server.address() as AddressInfo).port;
      server.close(() => resolvePort(free));
    });
    server.on('error', reject);
  });
}

export function waitForProcessMessage(
  child: ChildProcess,
  expectedType: string,
  forbiddenTypes: readonly string[] = [],
): Promise<ProcessMessage> {
  return new Promise((resolveMessage, rejectMessage) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onMessage = (rawMessage: unknown) => {
      const message = rawMessage as ProcessMessage;
      if (message.type === 'fatal') {
        cleanup();
        rejectMessage(new Error(
          `${message.error?.code ?? 'E2E_COMMAND_FAILED'}: ${message.error?.message ?? 'unknown error'}`,
        ));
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
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export function spawnOwnedE2EProcess(
  owner: TestProcessResourceOwner,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  const ownsProcessGroup = process.platform !== 'win32';
  return owner.trackChild(spawn(process.execPath, [...args], {
    ...options,
    detached: ownsProcessGroup,
  }), ownsProcessGroup);
}

export async function shutdownCredentialBroker(child: ChildProcess | null): Promise<void> {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('exit', () => resolveExit());
  });
  child.send?.({ type: 'shutdown' });
  await exited;
}

export async function runE2ECleanup(
  label: string,
  cleanups: readonly (() => void | Promise<void>)[],
): Promise<void> {
  const failures: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${label} cleanup failed`);
  }
}

export { TestProcessResourceOwner };
