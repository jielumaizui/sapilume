import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
const here = dirname(fileURLToPath(import.meta.url));
const mainPath = join(here, '..', 'dist', 'main.js');
const fixturesDir = join(here, '..', 'test-fixtures');
const running: Array<{ readonly child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>; readonly closed: Promise<void> }> = [];
const directories: string[] = [];

async function cleanupHookFixtures(): Promise<void> {
  const failures: unknown[] = [];
  for (const { child, closed } of running.splice(0)) {
    try {
      if (child.exitCode === null && child.signalCode === null && !child.kill()) {
        throw new Error(`hook fixture could not terminate child ${child.pid ?? 'unknown'}`);
      }
    } catch (error) {
      failures.push(error);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`hook fixture child ${child.pid ?? 'unknown'} did not close`)), 2_000);
        }),
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      clearTimeout(timer);
    }
  }
  for (const directory of directories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'hook bridge fixture cleanup failed');
}

afterEach(cleanupHookFixtures);

describe.skipIf(process.platform !== 'win32')('hook fixture close ownership', () => {
  it('reports termination failure and still closes the remaining fixture records', async () => {
    const nextKill = vi.fn(() => true);
    running.push(
      { child: { pid: 1, exitCode: null, signalCode: null, kill: () => false }, closed: Promise.resolve() },
      { child: { pid: 2, exitCode: null, signalCode: null, kill: nextKill }, closed: Promise.resolve() },
    );
    const failure = await cleanupHookFixtures().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([expect.objectContaining({ message: 'hook fixture could not terminate child 1' })]);
    expect(nextKill).toHaveBeenCalledTimes(1);
  });

  it('does not treat exit as close and releases its deadline timer', async () => {
    vi.useFakeTimers();
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    running.push({ child: { pid: 3, exitCode: 0, signalCode: null, kill: () => true }, closed });
    const result = cleanupHookFixtures().catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      const failure = await result;
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([expect.objectContaining({ message: 'hook fixture child 3 did not close' })]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      close();
      await result;
      vi.useRealTimers();
    }
  });
});

interface HookRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

function runHookBridge(stdin: string): Promise<HookRun> {
  return new Promise((resolveRun, rejectRun) => {
    // Hermetic: an isolated data dir and a codex home without an
    // installation_id, so the bridge never contacts a real core, the real
    // Keychain or the real user profile.
    const isolated = mkdtempSync(join(tmpdir(), 'sapilume-hook-proc-'));
    if (process.platform === 'win32') directories.push(isolated);
    mkdirSync(join(isolated, 'codex-home'), { recursive: true });
    const child = spawn(process.execPath, [mainPath, '--hook'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        SAPILUME_DATA_DIR: join(isolated, 'data'),
        CODEX_HOME: join(isolated, 'codex-home'),
      },
    });
    if (process.platform === 'win32') {
      running.push({ child, closed: new Promise<void>((resolve) => child.once('close', () => resolve())) });
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', rejectRun);
    // When the bridge rejects an oversized payload it destroys stdin; the
    // parent's remaining writes then raise EPIPE on POSIX and EOF on Windows,
    // both meaning the child closed the pipe early — either is expected.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'EOF') {
        rejectRun(error);
      }
    });
    child.once('close', (code) => {
      if (process.platform !== 'win32') rmSync(isolated, { recursive: true, force: true });
      resolveRun({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode: code,
      });
    });
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

function fixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf8');
}

describe('hook bridge process', () => {
  it('answers a valid SessionStart payload with an empty object and exit 0', async () => {
    const run = await runHookBridge(fixture('session-start-startup.json'));
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
  });

  it('answers a valid Stop payload with an empty object and exit 0', async () => {
    const run = await runHookBridge(fixture('stop.json'));
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
  });

  it('fails open on garbage input: empty object, exit 0, diagnostic on stderr', async () => {
    const run = await runHookBridge('this is not json');
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
    expect(run.stderr).toMatch(/invalid/i);
  });

  it('fails open on an oversized payload', async () => {
    const run = await runHookBridge(`{"pad":"${'x'.repeat(9 * 1024 * 1024)}"}`);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
    expect(run.stderr).toMatch(/bounded size/);
  });
});
