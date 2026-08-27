import { expect, test } from '@playwright/test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runE2ECleanup, spawnOwnedE2EProcess, TestProcessResourceOwner, waitForProcessMessage } from './process-message';
import { credentialSocketPathFor } from './credential-socket-path';

const credentialBrokerScript = fileURLToPath(new URL('./credential-broker.mjs', import.meta.url));

test('credential broker exits when its owning IPC channel disappears', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-e2e-resource-owner-'));
  const socketPath = credentialSocketPathFor(dataDir);
  const owner = new TestProcessResourceOwner();
  const broker = spawnOwnedE2EProcess(owner, [credentialBrokerScript, socketPath], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  try {
    await waitForProcessMessage(broker, 'credential-broker-ready');
    // Named pipes are not filesystem objects; the socket file assertions only
    // have an observable on hosts where the channel is a unix socket.
    if (process.platform !== 'win32') expect(existsSync(socketPath)).toBe(true);
    const exited = new Promise<void>((resolveExit) => broker.once('exit', () => resolveExit()));
    broker.disconnect();
    await exited;
    if (process.platform !== 'win32') expect(existsSync(socketPath)).toBe(false);
  } finally {
    await runE2ECleanup('credential broker disconnect proof', [() => owner.close(), () => rmSync(dataDir, { recursive: true, force: true })]);
  }
});

test('cleanup runs every resource step and preserves every failure', async () => {
  const first = new Error('first cleanup failure');
  const second = new Error('second cleanup failure');
  const executed: number[] = [];
  let failure: unknown = null;
  try {
    await runE2ECleanup('aggregate proof', [
      () => {
        executed.push(1);
        throw first;
      },
      () => {
        executed.push(2);
      },
      () => {
        executed.push(3);
        throw second;
      },
    ]);
  } catch (error) {
    failure = error;
  }
  expect(executed).toEqual([1, 2, 3]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([first, second]);
});
