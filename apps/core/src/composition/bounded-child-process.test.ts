import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { type BoundedChildProcessDependencies, boundedChildProcessUnconfirmedPids, runBoundedChildProcess } from './bounded-child-process.js';

const base = {
  command: process.execPath,
  cwd: process.cwd(),
  environment: {},
  stdin: null,
  stderrLimitBytes: 1024,
  terminationConfirmationMs: 2_000,
} as const;

function streamFailureChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: (signal: NodeJS.Signals) => boolean;
    unref: () => void;
  };
  child.pid = 42_424;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    queueMicrotask(() => {
      child.emit('exit', null, 'SIGKILL');
      child.stdin.emit('close');
      child.stdout.emit('close');
      child.stderr.emit('close');
      child.emit('close', null, 'SIGKILL');
    });
    return true;
  };
  child.unref = () => undefined;
  const dependencies = {
    spawn: (() => child) as unknown as BoundedChildProcessDependencies['spawn'],
  };
  return { child, dependencies };
}

describe('bounded child process supervisor', () => {
  it('forcefully terminates a real child at the phase deadline and confirms close', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'setInterval(() => {}, 1000)'],
      deadlineMs: 100,
      stdoutLimitBytes: 1024,
    });

    expect(result).toMatchObject({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
  });

  it('forcefully terminates an aborted real child and confirms close before settling', async () => {
    const controller = new AbortController();
    const completion = runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'setInterval(() => {}, 1000)'],
      deadlineMs: 5_000,
      stdoutLimitBytes: 1024,
      signal: controller.signal,
    });
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      await expect(completion).resolves.toMatchObject({ status: 'ABORTED', terminationConfirmed: true });
      expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
    } finally {
      if (process.platform === 'win32') clearTimeout(timer);
    }
  });

  it('stops reading and terminates a real child as soon as stdout crosses its cap', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.stdout.write(Buffer.alloc(4096))'],
      deadlineMs: 5_000,
      stdoutLimitBytes: 128,
    });

    expect(result).toMatchObject({ status: 'OUTPUT_LIMIT_TERMINATED', stream: 'stdout', terminationConfirmed: true });
  });

  it('applies the same real deadline owner at every candidate hang window without blocking the Core timer', async () => {
    const scripts = {
      TEST_HANG_BEFORE_DB: `setInterval(() => {}, 1000)`,
      TEST_HANG_IN_SQLITE: [
        `import { DatabaseSync } from 'node:sqlite'`,
        `const db = new DatabaseSync(':memory:')`,
        `db.exec('CREATE TABLE t(v); BEGIN IMMEDIATE; INSERT INTO t VALUES (1)')`,
        `setInterval(() => {}, 1000)`,
      ].join('; '),
      TEST_HANG_BEFORE_RECEIPT: `await Promise.resolve(); setInterval(() => {}, 1000)`,
      TEST_HANG_AFTER_RECEIPT: `process.stdout.write(Buffer.from([0,0,0,2,123,125])); setInterval(() => {}, 1000)`,
    } as const;
    for (const [hangPoint, script] of Object.entries(scripts)) {
      let timerAdvanced = false;
      const timer = setTimeout(() => {
        timerAdvanced = true;
      }, 10);
      const result = await runBoundedChildProcess({
        ...base,
        arguments: ['--input-type=module', '-e', script],
        deadlineMs: 100,
        stdoutLimitBytes: 1024,
      }).finally(() => {
        if (process.platform === 'win32') clearTimeout(timer);
      });
      clearTimeout(timer);
      expect(result, hangPoint).toMatchObject({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
      expect(timerAdvanced, hangPoint).toBe(true);
    }
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });

  it('caps stderr incrementally and reports an absent executable as a spawn failure', async () => {
    const capped = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.stderr.write(Buffer.alloc(4096))'],
      deadlineMs: 5_000,
      stdoutLimitBytes: 1024,
      stderrLimitBytes: 128,
    });
    expect(capped).toMatchObject({ status: 'OUTPUT_LIMIT_TERMINATED', stream: 'stderr', terminationConfirmed: true });
    const absent = await runBoundedChildProcess({
      ...base,
      command: '/sapilume/definitely-absent-node',
      arguments: [],
      deadlineMs: 100,
      stdoutLimitBytes: 1024,
    });
    expect(absent).toMatchObject({ status: 'SPAWN_FAILED' });
  });

  it.each(['stdin', 'stdout', 'stderr'] as const)('owns an asynchronous %s error, terminates once, and removes stream listeners', async (stream) => {
    const { child, dependencies } = streamFailureChild();
    const completion = runBoundedChildProcess(
      {
        ...base,
        arguments: [],
        stdin: Buffer.from('request'),
        deadlineMs: 5_000,
        stdoutLimitBytes: 1024,
      },
      dependencies,
    );

    child[stream].emit('error', new Error(`synthetic ${stream} failure`));

    await expect(completion).resolves.toEqual({
      status: 'STREAM_FAILED',
      stream,
      reason: `synthetic ${stream} failure`,
      terminationConfirmed: true,
    });
    expect(child[stream].listenerCount('error')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
    expect(child.listenerCount('exit')).toBe(0);
    expect(child.listenerCount('close')).toBe(0);
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });

  it('keeps the parent alive when a real child closes stdin during a buffered write', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.stdin.destroy(); setTimeout(() => process.exit(0), 100)'],
      stdin: Buffer.alloc(8 * 1024 * 1024),
      deadlineMs: 5_000,
      stdoutLimitBytes: 1024,
    });

    expect(result).toMatchObject({ status: 'STREAM_FAILED', stream: 'stdin', terminationConfirmed: true });
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });

  it('preserves the first stream failure when another stream errors before close', async () => {
    const { child, dependencies } = streamFailureChild();
    const completion = runBoundedChildProcess(
      {
        ...base,
        arguments: [],
        stdin: Buffer.from('request'),
        deadlineMs: 5_000,
        stdoutLimitBytes: 1024,
      },
      dependencies,
    );

    child.stdout.emit('error', new Error('primary stdout failure'));
    child.stderr.emit('error', new Error('secondary stderr failure'));

    await expect(completion).resolves.toMatchObject({
      status: 'STREAM_FAILED',
      stream: 'stdout',
      reason: 'primary stdout failure',
      terminationConfirmed: true,
    });
  });
});
