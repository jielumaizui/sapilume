import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_READER_CALL_TIMEOUT_MS } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { PosixCodexAppServerProcessLifecycle } from './codex-app-server-process-lifecycle.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { WindowsCodexAppServerProcessLifecycle } from './platform/windows-codex-app-server-process-lifecycle.js';

const directories: string[] = [];
const TERMINAL_PROTOCOL_TEST_HARD_FENCE_MS = process.platform === 'win32' ? HISTORY_READER_CALL_TIMEOUT_MS + 3_000 : 1_000;
afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('app-server fixture cleanup failed', [
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
      () => vi.restoreAllMocks(),
    ]);
    return;
  }
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true, maxRetries: 0, retryDelay: 100 });
  vi.restoreAllMocks();
});

async function waitForFile(path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 2_000;
    const poll = (): void => {
      if (existsSync(path)) {
        resolve();
      } else if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${path}`));
      } else {
        setTimeout(poll, 10);
      }
    };
    poll();
  });
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`process ${pid} did not exit`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function waitForChildClose(closed: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('test app-server child did not close')), 2_000);
    void closed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function settleWithin<T>(completion: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('test completion hard fence expired')), timeoutMs);
    void completion.then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function testLifecycle(sessionSettlement: 'baseline-posix' | 'bounded-windows') {
  return {
    detached: false,
    sessionSettlement,
    terminate: async (child: ChildProcessWithoutNullStreams, closed: Promise<void>): Promise<void> => {
      child.stdin.end();
      const closedGracefully = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 250);
        void closed.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (closedGracefully) return;
      child.kill('SIGKILL');
      await waitForChildClose(closed);
    },
  } as const;
}

describe('CodexAppServerClient', () => {
  it.skipIf(process.platform !== 'win32')('preserves Chinese and emoji from a child writing UTF-8 in separate byte writes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-utf8-'));
    directories.push(directory);
    const script = join(directory, 'split-utf8-server.mjs');
    const closedMarker = join(directory, 'closed');
    const text = '中文😀𠮷';
    writeFileSync(
      script,
      `
      import { writeFileSync } from 'node:fs';
      import readline from 'node:readline';
      import { setTimeout } from 'node:timers/promises';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        if (message.method === 'thread/read') {
          const bytes = Buffer.from(JSON.stringify({ id: message.id, result: { text: ${JSON.stringify(text)} } }) + '\\n');
          for (let offset = 0; offset < bytes.length; offset += 1) {
            await new Promise((resolve, reject) => process.stdout.write(bytes.subarray(offset, offset + 1), (error) => error ? reject(error) : resolve()));
            await setTimeout(1);
          }
        }
      }
      writeFileSync(${JSON.stringify(closedMarker)}, 'closed');
      `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: testLifecycle('bounded-windows'),
    });
    await expect(
      client.read({ nativeSessionId: 'utf8', signal: new AbortController().signal, deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS }),
    ).resolves.toEqual({ text });
    expect(readFileSync(closedMarker, 'utf8')).toBe('closed');
  });

  it('uses the platform reader budget for child startup and protocol work', () => {
    expect(HISTORY_READER_CALL_TIMEOUT_MS).toBe(process.platform === 'win32' ? 15_000 : 5_000);
  });

  it('pages active and archived CLI threads in one initialized child', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-list-'));
    directories.push(directory);
    const script = join(directory, 'fake-list-server.mjs');
    writeFileSync(
      script,
      `
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        }
        if (message.method === 'thread/list') {
          if (message.params.sourceKinds.join(',') !== 'cli') process.exit(2);
          if (message.params.useStateDbOnly !== true) process.exit(3);
          const id = message.params.archived ? 'archived' : 'active';
          process.stdout.write(JSON.stringify({
            id: message.id,
            result: { data: [{ id }], nextCursor: null },
          }) + '\\n');
        }
      }
    `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: testLifecycle('baseline-posix'),
    });
    await expect(
      client.list({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
      }),
    ).resolves.toEqual([
      { archived: false, page: { data: [{ id: 'active' }], nextCursor: null } },
      { archived: true, page: { data: [{ id: 'archived' }], nextCursor: null } },
    ]);
  });

  it.each([null, {}, { enabled: false }, { enabled: true }])('restores only the owned plugin config through public JSON-RPC (%j)', async (value) => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-config-'));
    directories.push(directory);
    const script = join(directory, 'config-server.mjs');
    const requestPath = join(directory, 'request.json');
    const closedMarker = join(directory, 'closed');
    writeFileSync(
      script,
      `
      import { writeFileSync } from 'node:fs';
      import readline from 'node:readline';
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        else if (message.method === 'config/value/write') {
          writeFileSync(${JSON.stringify(requestPath)}, JSON.stringify(message.params));
          process.stdout.write(
            JSON.stringify({
              id: message.id,
              result: { status: 'ok', version: 'saved', filePath: ${JSON.stringify(join(directory, 'config.toml'))} },
            }) + '\\n',
          );
        }
      }
      writeFileSync(${JSON.stringify(closedMarker)}, 'closed');
    `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: testLifecycle('bounded-windows'),
    });
    await client.restorePluginConfiguration({ value, signal: new AbortController().signal, deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS });
    expect(JSON.parse(readFileSync(requestPath, 'utf8'))).toEqual({
      keyPath: 'plugins."sapilume@sapilume-local"',
      value,
      mergeStrategy: 'replace',
    });
    expect(readFileSync(closedMarker, 'utf8')).toBe('closed');
  });

  it('initializes stdio then issues the exact thread/read request', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-'));
    directories.push(directory);
    const script = join(directory, 'fake-app-server.mjs');
    const closedMarker = join(directory, 'closed');
    writeFileSync(
      script,
      `
      import { writeFileSync } from 'node:fs';
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: 'fake' } }) + '\\n');
        }
        if (message.method === 'thread/read') {
          process.stdout.write(JSON.stringify({
            id: message.id,
            result: { thread: {
              id: message.params.threadId,
              sessionId: message.params.threadId,
              cliVersion: '0.147.0',
              turns: [],
            } },
          }) + '\\n');
        }
      }
      writeFileSync(${JSON.stringify(closedMarker)}, 'closed');
    `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: testLifecycle('bounded-windows'),
    });
    await expect(
      client.read({
        nativeSessionId: 'thread-1',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
      }),
    ).resolves.toMatchObject({ thread: { id: 'thread-1', cliVersion: '0.147.0' } });
    expect(readFileSync(closedMarker, 'utf8')).toBe('closed');
  });

  it('owns the POSIX envelope and decoder end listeners until cleanup completes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-baseline-'));
    directories.push(directory);
    const script = join(directory, 'baseline-envelope.mjs');
    writeFileSync(
      script,
      `
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        if (message.method === 'thread/read') process.stdout.write(JSON.stringify({ id: message.id, result: { thread: {} } }) + '\\n');
      }
    `,
    );
    let listeners: Record<string, number> | null = null;
    let ownedChild: ChildProcessWithoutNullStreams | null = null;
    let ownedEndListener: (() => void) | undefined;
    const externalEndListener = (): void => undefined;
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: {
        detached: false,
        sessionSettlement: 'baseline-posix',
        terminate: async (child, closed) => {
          ownedChild = child;
          ownedEndListener = child.stdout.listeners('end').find((listener) => listener.name === 'stdoutEnd') as (() => void) | undefined;
          child.stdout.on('end', externalEndListener);
          listeners = {
            stdoutData: child.stdout.listenerCount('data'),
            stdoutEnd: child.stdout.listeners('end').filter((listener) => listener === ownedEndListener).length,
            stdoutError: child.stdout.listenerCount('error'),
            stderrData: child.stderr.listenerCount('data'),
            stderrError: child.stderr.listenerCount('error'),
            stdinError: child.stdin.listenerCount('error'),
            childError: child.listenerCount('error'),
            childExit: child.listenerCount('exit'),
            childClose: child.listenerCount('close'),
          };
          child.stdin.end();
          await waitForChildClose(closed);
        },
      },
    });

    await expect(
      client.read({ nativeSessionId: 'baseline-listeners', signal: new AbortController().signal, deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS }),
    ).resolves.toEqual({ thread: {} });
    expect(listeners).toEqual({
      stdoutData: 1,
      stdoutEnd: 1,
      stdoutError: 0,
      stderrData: 1,
      stderrError: 0,
      stdinError: 1,
      childError: 1,
      childExit: 1,
      childClose: 1,
    });
    expect(ownedChild).not.toBeNull();
    const child = ownedChild as unknown as ChildProcessWithoutNullStreams;
    expect(child.stdout.listenerCount('data')).toBe(0);
    expect(ownedEndListener).toBeTypeOf('function');
    expect(child.stdout.listeners('end')).not.toContain(ownedEndListener);
    expect(child.stdout.listeners('end')).toContain(externalEndListener);
    child.stdout.off('end', externalEndListener);
    expect(child.stderr.listenerCount('data')).toBe(0);
    expect(child.stdin.listenerCount('error')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
    expect(child.listenerCount('exit')).toBe(0);
    expect(child.listenerCount('close')).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')('charges invocation and spawn setup against the bounded Windows deadline', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-deadline-'));
    directories.push(directory);
    const script = join(directory, 'deadline-child.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1_000);\n');
    const realNow = Date.now.bind(Date);
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      if (calls === 1) return 1_000;
      if (calls === 2) return 1_100;
      return realNow();
    });
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: new WindowsCodexAppServerProcessLifecycle(),
    });

    const failure = await client
      .read({ nativeSessionId: 'deadline', signal: new AbortController().signal, deadlineAtMs: 1_050 })
      .catch((error: unknown) => error);
    const primary = failure instanceof AggregateError ? (failure.errors[0] as Error) : (failure as Error);
    expect(primary.message).toBe('CODEX_THREAD_READ_DEADLINE');
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('rejects immediately when the protocol becomes terminal after initialize and before the first request', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-terminal-'));
    directories.push(directory);
    const script = join(directory, 'terminal-after-initialize.mjs');
    const unexpectedRequest = join(directory, 'unexpected-request');
    writeFileSync(
      script,
      `
      import { writeFileSync } from 'node:fs';
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n' + '{invalid-json}\\n');
        }
        if (message.method === 'thread/read') writeFileSync(${JSON.stringify(unexpectedRequest)}, 'written');
      }
    `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: testLifecycle('bounded-windows'),
    });

    await expect(
      settleWithin(
        client.read({
          nativeSessionId: 'must-not-register',
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
        }),
        TERMINAL_PROTOCOL_TEST_HARD_FENCE_MS,
      ),
    ).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(existsSync(unexpectedRequest)).toBe(false);
  });

  it('settles a pending request when the initialized child exits without a response', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-exit-'));
    directories.push(directory);
    const script = join(directory, 'exit-after-initialize.mjs');
    writeFileSync(
      script,
      `
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        }
        if (message.method === 'thread/read') process.exit(23);
      }
    `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: createCodexPlatformPolicy().processLifecycle,
    });

    const failure = await client
      .read({
        nativeSessionId: 'child-exits',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
      })
      .catch((error: unknown) => error);
    if (process.platform === 'win32') {
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([
        expect.objectContaining({ message: 'app-server exited: 23' }),
        expect.objectContaining({ message: 'CODEX_APP_SERVER_PROCESS_TREE_TERMINATION_FAILED' }),
      ]);
    } else {
      expect(failure).toMatchObject({ message: 'app-server exited: 23' });
    }
  });

  it('preserves primary protocol failure before every cleanup failure', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-errors-'));
    directories.push(directory);
    const script = join(directory, 'invalid-protocol.mjs');
    writeFileSync(
      script,
      `
      process.stdin.once('data', () => process.stdout.write('{invalid-json}\\n'));
    `,
    );
    const cleanupFailure = new Error('synthetic cleanup failure');
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: {
        detached: false,
        sessionSettlement: 'bounded-windows',
        terminate: async (child, closed) => {
          child.stderr.emit('error', new Error('synthetic cleanup stdio failure'));
          child.stdin.end();
          await waitForChildClose(closed);
          throw cleanupFailure;
        },
      },
    });

    const failure = await client
      .read({
        nativeSessionId: 'ordered-errors',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    const [primary, cleanup] = (failure as AggregateError).errors as unknown[];
    expect(primary).toMatchObject({ message: 'CODEX_APP_SERVER_PROTOCOL_INVALID' });
    expect(cleanup).toBeInstanceOf(AggregateError);
    expect((cleanup as AggregateError).errors).toEqual([
      expect.objectContaining({ message: 'app-server stderr failed: synthetic cleanup stdio failure' }),
      cleanupFailure,
    ]);
  });

  it('reports a stdio failure during cleanup and removes every child listener', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-stdio-'));
    directories.push(directory);
    const script = join(directory, 'stdio-cleanup.mjs');
    writeFileSync(
      script,
      `
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        if (message.method === 'thread/read') process.stdout.write(JSON.stringify({ id: message.id, result: { thread: {} } }) + '\\n');
      }
    `,
    );
    let ownedChild: ChildProcessWithoutNullStreams | null = null;
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: {
        detached: false,
        sessionSettlement: 'bounded-windows',
        terminate: async (child, closed) => {
          ownedChild = child;
          for (let index = 0; index < 20; index += 1) {
            child.stderr.emit('error', new Error('synthetic cleanup stdio failure'));
          }
          child.stdin.end();
          await waitForChildClose(closed);
        },
      },
    });

    await expect(
      client.read({
        nativeSessionId: 'stdio-cleanup',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
      }),
    ).rejects.toThrow('app-server stderr failed: synthetic cleanup stdio failure');
    expect(ownedChild).not.toBeNull();
    expect(ownedChild!.stdout.listenerCount('data')).toBe(0);
    expect(ownedChild!.stdout.listenerCount('error')).toBe(0);
    expect(ownedChild!.stderr.listenerCount('data')).toBe(0);
    expect(ownedChild!.stderr.listenerCount('error')).toBe(0);
    expect(ownedChild!.stdin.listenerCount('error')).toBe(0);
    expect(ownedChild!.listenerCount('error')).toBe(0);
    expect(ownedChild!.listenerCount('exit')).toBe(0);
    expect(ownedChild!.listenerCount('close')).toBe(0);
  });

  it('drains post-result output without parsing or counting it during bounded Windows cleanup', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-drain-'));
    directories.push(directory);
    const script = join(directory, 'post-result-output.mjs');
    writeFileSync(
      script,
      `
      import readline from 'node:readline';
      const lines = readline.createInterface({ input: process.stdin });
      for await (const line of lines) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
        if (message.method === 'thread/read') process.stdout.write(JSON.stringify({ id: message.id, result: { thread: {} } }) + '\\n');
      }
    `,
    );
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: {
        detached: false,
        sessionSettlement: 'bounded-windows',
        terminate: async (child, closed) => {
          const chunk = Buffer.alloc(1024 * 1024, 'x');
          for (let index = 0; index < 70; index += 1) child.stdout.emit('data', chunk);
          child.stdin.end();
          await waitForChildClose(closed);
        },
      },
    });

    await expect(
      client.read({
        nativeSessionId: 'drain-only',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
      }),
    ).resolves.toEqual({
      thread: {},
    });
  });

  it('cancels a hung app-server child at the caller boundary', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-'));
    directories.push(directory);
    const script = join(directory, 'hung-app-server.mjs');
    const pidFile = join(directory, 'pid');
    writeFileSync(
      script,
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `,
    );
    const controller = new AbortController();
    const client = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: createCodexPlatformPolicy().processLifecycle,
    });
    const request = client.read({
      nativeSessionId: 'thread-1',
      signal: controller.signal,
      deadlineAtMs: Date.now() + HISTORY_READER_CALL_TIMEOUT_MS,
    });
    if (process.platform === 'win32') void request.catch(() => undefined);
    let primaryFailure: unknown;
    let failed = false;
    try {
      await waitForFile(pidFile);
      controller.abort();
      await expect(request).rejects.toThrow('CODEX_THREAD_READ_CANCELLED');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await waitForProcessExit(pid);
    } catch (error) {
      failed = true;
      primaryFailure = error;
      throw error;
    } finally {
      if (process.platform === 'win32') {
        controller.abort();
        try {
          await settleWithin(
            request.catch(() => undefined),
            TERMINAL_PROTOCOL_TEST_HARD_FENCE_MS,
          );
        } catch (error) {
          if (failed) throw new AggregateError([primaryFailure, error], 'app-server assertion and request settlement failed');
          throw error;
        }
      }
    }
  });

  it.skipIf(process.platform === 'win32')('terminates the owned POSIX app-server process group', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-tree-'));
    directories.push(directory);
    const script = join(directory, 'parent.mjs');
    const pidsFile = join(directory, 'pids.json');
    writeFileSync(
      script,
      `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify([process.pid, grandchild.pid]));
      setInterval(() => {}, 1000);
    `,
    );
    const controller = new AbortController();
    const request = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: new PosixCodexAppServerProcessLifecycle(),
    }).read({
      nativeSessionId: 'thread-tree',
      signal: controller.signal,
      deadlineAtMs: Date.now() + 10_000,
    });
    await waitForFile(pidsFile);
    const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as number[];
    controller.abort();
    await expect(request).rejects.toThrow('CODEX_THREAD_READ_CANCELLED');
    await Promise.all(pids.map(waitForProcessExit));
  });

  it.skipIf(process.platform !== 'win32')('terminates the whole Windows app-server process tree', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-codex-app-server-tree-'));
    directories.push(directory);
    const script = join(directory, 'parent.mjs');
    const pidsFile = join(directory, 'pids.json');
    writeFileSync(
      script,
      `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify([process.pid, grandchild.pid]));
      setInterval(() => {}, 1000);
    `,
    );
    const controller = new AbortController();
    const request = new CodexAppServerClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
      processLifecycle: new WindowsCodexAppServerProcessLifecycle(),
    }).read({
      nativeSessionId: 'thread-tree',
      signal: controller.signal,
      deadlineAtMs: Date.now() + 10_000,
    });
    void request.catch(() => undefined);
    let primaryFailure: unknown;
    let failed = false;
    try {
      await waitForFile(pidsFile);
      const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as number[];
      controller.abort();
      await expect(request).rejects.toThrow('CODEX_THREAD_READ_CANCELLED');
      await Promise.all(pids.map(waitForProcessExit));
    } catch (error) {
      failed = true;
      primaryFailure = error;
      throw error;
    } finally {
      controller.abort();
      try {
        await settleWithin(
          request.catch(() => undefined),
          TERMINAL_PROTOCOL_TEST_HARD_FENCE_MS,
        );
      } catch (error) {
        if (failed) throw new AggregateError([primaryFailure, error], 'app-server assertion and request settlement failed');
        throw error;
      }
    }
  });
});
