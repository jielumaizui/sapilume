import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { credentialSocketPathFor } from './credential-socket-path';
import { withOwnedBrowserProfile } from './owned-browser-profile';
import {
  closeLoopbackServer,
  freePort,
  listenOnLoopback,
  runE2ECleanup,
  runE2EWithCleanup,
  shutdownCoreProcess,
  shutdownCredentialBroker,
  spawnOwnedE2EProcess,
  TestProcessResourceOwner,
  waitForProcessExit,
  waitForProcessMessage,
} from './process-message';

const credentialBrokerScript = fileURLToPath(new URL('./credential-broker.mjs', import.meta.url));
const processLifecycleChild = fileURLToPath(new URL('./process-lifecycle-child.mjs', import.meta.url));

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function provePortReusable(port: number): Promise<void> {
  const server = createServer();
  await runE2EWithCleanup('port reuse proof', async () => {
    await listenOnLoopback(server, port);
  }, [() => closeLoopbackServer(server)]);
}

test('credential broker exits when its owning IPC channel disappears', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-e2e-resource-owner-'));
  const socketPath = credentialSocketPathFor(dataDir);
  const owner = new TestProcessResourceOwner();
  const broker = spawnOwnedE2EProcess(owner, [credentialBrokerScript, socketPath], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  await runE2EWithCleanup(
    'credential broker disconnect proof',
    async () => {
      try {
        await waitForProcessMessage(broker, 'credential-broker-ready');
        // Named pipes are not filesystem objects; the socket file assertions only
        // have an observable on hosts where the channel is a unix socket.
        if (process.platform !== 'win32') expect(existsSync(socketPath)).toBe(true);
        const exited = waitForProcessExit(broker, 'credential broker IPC disconnect', 2_000);
        broker.disconnect();
        await exited;
        if (process.platform !== 'win32') expect(existsSync(socketPath)).toBe(false);
      } finally {
        if (process.platform !== 'win32') {
          await runE2ECleanup('credential broker disconnect proof', [() => owner.close(), () => rmSync(dataDir, { recursive: true, force: true })]);
        }
      }
    },
    process.platform === 'win32' ? [() => owner.close(), () => rmSync(dataDir, { recursive: true, force: true })] : [],
  );
});

test('a stuck cooperative Core stop reaches the force owner, releases its port and held file, and preserves the timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-e2e-stuck-cleanup-'));
  const port = await freePort();
  const owner = new TestProcessResourceOwner();
  const child = spawnOwnedE2EProcess(owner, [processLifecycleChild, String(port), join(root, 'held.lock')], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let ready: Awaited<ReturnType<typeof waitForProcessMessage>> | undefined;
  let forceReached = false;
  let removalReached = false;
  let failure: unknown;
  try {
    ready = await waitForProcessMessage(child, 'fixture-ready');
    await runE2ECleanup(
      'stuck Core proof',
      [
        () => shutdownCoreProcess(child, 100),
        async () => {
          forceReached = true;
          await owner.close();
        },
        () => {
          removalReached = true;
          rmSync(root, { recursive: true, force: false });
        },
      ],
      5_000,
    );
  } catch (error) {
    failure = error;
  } finally {
    if (process.platform === 'win32') {
      await runE2ECleanup('stuck process fixture retirement', [() => owner.close(), () => rmSync(root, { recursive: true, force: true })]);
    } else {
      await owner.close().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors.map(String).join('\n')).toContain('E2E_PROCESS_MESSAGE_DEADLINE_EXCEEDED');
  expect(forceReached).toBe(true);
  expect(removalReached).toBe(true);
  expect(ready?.pid).toBe(child.pid);
  expect(processIsAlive(ready!.pid!)).toBe(false);
  expect(existsSync(root)).toBe(false);
  await provePortReusable(port);
});

test('a nonresponsive broker cannot block its force owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-e2e-stuck-broker-'));
  const owner = new TestProcessResourceOwner();
  const child = spawnOwnedE2EProcess(owner, [processLifecycleChild, String(await freePort()), join(root, 'held.lock')], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let forceReached = false;
  let failure: unknown;
  try {
    await waitForProcessMessage(child, 'fixture-ready');
    await runE2ECleanup(
      'stuck broker proof',
      [
        () => shutdownCredentialBroker(child, 100),
        async () => {
          forceReached = true;
          await owner.close();
        },
        () => rmSync(root, { recursive: true, force: false }),
      ],
      5_000,
    );
  } catch (error) {
    failure = error;
  } finally {
    if (process.platform === 'win32') {
      await runE2ECleanup('stuck process fixture retirement', [() => owner.close(), () => rmSync(root, { recursive: true, force: true })]);
    } else {
      await owner.close().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors.map(String).join('\n')).toContain('E2E_PROCESS_EXIT_DEADLINE_EXCEEDED');
  expect(forceReached).toBe(true);
});

test('body and cleanup failures are preserved together while every cleanup still runs', async () => {
  const primary = new Error('primary failure');
  const cleanup = new Error('cleanup failure');
  const executed: number[] = [];
  let failure: unknown;
  try {
    await runE2EWithCleanup('combined proof', () => {
      throw primary;
    }, [
      () => {
        executed.push(1);
        throw cleanup;
      },
      () => {
        executed.push(2);
      },
    ]);
  } catch (error) {
    failure = error;
  }
  expect(executed).toEqual([1, 2]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([primary, cleanup]);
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

test('a loopback listener acquisition failure settles while the owned listener remains closable', async () => {
  const owner = createServer();
  const candidate = createServer();
  let port = 0;
  let failure: unknown;
  await runE2EWithCleanup('loopback listener acquisition proof', async () => {
    port = await listenOnLoopback(owner);
    try {
      await runE2EWithCleanup('rejected loopback listener', async () => {
        await listenOnLoopback(candidate, port);
      }, [() => closeLoopbackServer(candidate)]);
    } catch (error) {
      failure = error;
    }
  }, [() => closeLoopbackServer(candidate), () => closeLoopbackServer(owner)]);
  expect(failure).toMatchObject({ code: 'EADDRINUSE' });
  await provePortReusable(port);
});

test('an owned browser profile is removed when launch rejects before returning a context', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'sapilume-browser-profile-owner-'));
  const profile = join(parent, 'profile');
  const adjacent = join(parent, 'adjacent');
  mkdirSync(adjacent);
  const primary = new Error('launch failed before context return');
  await runE2EWithCleanup('launch rejection oracle parent', async () => {
    let failure: unknown;
    try {
      await withOwnedBrowserProfile(
        'launch rejection proof',
        {
          createProfile: () => {
            mkdirSync(profile);
            return profile;
          },
          launch: async () => Promise.reject(primary),
        },
        async () => undefined,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(primary);
    expect(existsSync(profile)).toBe(false);
    expect(existsSync(adjacent)).toBe(true);
  }, [() => rmSync(parent, { recursive: true, force: true })]);
});

test('a context close rejection cannot skip exact profile removal or replace the body failure', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'sapilume-browser-profile-owner-'));
  const profile = join(parent, 'profile');
  const adjacent = join(parent, 'adjacent');
  mkdirSync(adjacent);
  const primary = new Error('profile body failed');
  const closeFailure = new Error('context close failed');
  await runE2EWithCleanup('context close rejection oracle parent', async () => {
    let failure: unknown;
    try {
      await withOwnedBrowserProfile(
        'context close rejection proof',
        {
          createProfile: () => {
            mkdirSync(profile);
            return profile;
          },
          launch: async () => ({ close: async () => Promise.reject(closeFailure) }),
        },
        async () => Promise.reject(primary),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([primary, closeFailure]);
    expect(existsSync(profile)).toBe(false);
    expect(existsSync(adjacent)).toBe(true);
  }, [() => rmSync(parent, { recursive: true, force: true })]);
});
