import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAppServerThreadClient } from './codex-app-server-thread-client.js';

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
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
    } catch {
      return;
    }
    if (Date.now() >= deadline) throw new Error(`process ${pid} did not exit`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('CodexAppServerThreadClient', () => {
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
    const client = new CodexAppServerThreadClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
    });
    await expect(
      client.list({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).resolves.toEqual([
      { archived: false, page: { data: [{ id: 'active' }], nextCursor: null } },
      { archived: true, page: { data: [{ id: 'archived' }], nextCursor: null } },
    ]);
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
    const client = new CodexAppServerThreadClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
    });
    await expect(
      client.read({
        nativeSessionId: 'thread-1',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).resolves.toMatchObject({ thread: { id: 'thread-1', cliVersion: '0.147.0' } });
    expect(readFileSync(closedMarker, 'utf8')).toBe('closed');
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
    const client = new CodexAppServerThreadClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
    });
    const request = client.read({
      nativeSessionId: 'thread-1',
      signal: controller.signal,
      deadlineAtMs: Date.now() + 5_000,
    });
    await waitForFile(pidFile);
    controller.abort();
    await expect(request).rejects.toThrow('CODEX_THREAD_READ_CANCELLED');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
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
    const request = new CodexAppServerThreadClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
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
    const request = new CodexAppServerThreadClient({
      executable: process.execPath,
      codexHome: directory,
      args: [script],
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
});
