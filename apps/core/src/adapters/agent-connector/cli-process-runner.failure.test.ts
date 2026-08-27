import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const processMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  terminateTree: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: processMocks.execFile,
  spawn: processMocks.spawn,
}));

vi.mock('./windows-process-tree.js', () => ({
  terminateWindowsProcessTree: processMocks.terminateTree,
}));

import { runCliProcess } from './cli-process-runner.js';

function controlledChild(): {
  readonly child: EventEmitter & Record<string, unknown>;
  readonly stdout: EventEmitter;
  readonly stderr: EventEmitter;
  readonly close: () => void;
  readonly kill: ReturnType<typeof vi.fn>;
} {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const close = (): void => {
    child['exitCode'] = 137;
    child.emit('close', 137, null);
  };
  const kill = vi.fn(() => {
    queueMicrotask(close);
    return true;
  });
  Object.assign(child, {
    stdout,
    stderr,
    pid: 43_001,
    exitCode: null,
    signalCode: null,
    kill,
  });
  return { child, stdout, stderr, close, kill };
}

beforeEach(() => {
  processMocks.execFile.mockReset();
  processMocks.spawn.mockReset();
  processMocks.terminateTree.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('POSIX CLI runner baseline delegation', () => {
  it('passes pre-aborted and invalid budgets through the unchanged execFile envelope', async () => {
    const controller = new AbortController();
    controller.abort();
    const baselineError = new Error('synthetic execFile baseline result');
    processMocks.execFile.mockImplementation((_executable, _args, options, callback) => {
      expect(options).toMatchObject({ timeout: 0, maxBuffer: 0, windowsHide: true, signal: controller.signal });
      callback(baselineError, 'baseline stdout', 'baseline stderr');
    });

    const result = await runCliProcess({
      invocation: { executable: 'baseline-command', args: ['--version'], env: { BASELINE: '1' } },
      timeoutMs: 0,
      maxBuffer: 0,
      platform: 'darwin',
      signal: controller.signal,
    });

    expect(result).toEqual({ error: baselineError, stdout: 'baseline stdout', stderr: 'baseline stderr' });
    expect(processMocks.spawn).not.toHaveBeenCalled();
  });
});

describe('Windows CLI runner failure settlement', () => {
  it('does not spawn an already-aborted Windows command', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await runCliProcess({
      invocation: { executable: 'must-not-run.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
      signal: controller.signal,
    });

    expect(result.error).toMatchObject({ code: 'ABORT_ERR', killed: true, message: 'AGENT_CLI_PROCESS_ABORTED' });
    expect(processMocks.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [{ timeoutMs: 0, maxBuffer: 1_024 }, 'AGENT_CLI_PROCESS_TIMEOUT_INVALID'],
    [{ timeoutMs: Number.NaN, maxBuffer: 1_024 }, 'AGENT_CLI_PROCESS_TIMEOUT_INVALID'],
    [{ timeoutMs: 10_000, maxBuffer: 0 }, 'AGENT_CLI_MAX_BUFFER_INVALID'],
    [{ timeoutMs: 10_000, maxBuffer: Number.POSITIVE_INFINITY }, 'AGENT_CLI_MAX_BUFFER_INVALID'],
  ] as const)('does not spawn when the Windows process budget is invalid: %j', async (budget, expectedError) => {
    const result = await runCliProcess({
      invocation: { executable: 'must-not-run.exe', args: [], env: {} },
      ...budget,
      platform: 'win32',
    });

    expect(result.error).toMatchObject({ code: 'ERR_INVALID_ARG_VALUE', message: expectedError });
    expect(processMocks.spawn).not.toHaveBeenCalled();
  });

  it('normalizes a synchronous Windows spawn failure into the runner result without losing its cause', async () => {
    const spawnFailure = Object.assign(new Error('synthetic synchronous spawn failure'), { code: 'ENOENT' });
    processMocks.spawn.mockImplementation(() => {
      throw spawnFailure;
    });

    const result = await runCliProcess({
      invocation: { executable: 'missing.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
    });

    expect(result.error).toMatchObject({ code: 'ENOENT', message: 'AGENT_CLI_PROCESS_ERROR: synthetic synchronous spawn failure' });
    expect(result.error?.cause).toBe(spawnFailure);
  });

  it('charges synchronous spawn setup against the Windows deadline', async () => {
    const fixture = controlledChild();
    processMocks.spawn.mockReturnValue(fixture.child);
    processMocks.terminateTree.mockResolvedValue(undefined);
    const realNow = Date.now.bind(Date);
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      if (calls === 1) return 1_000;
      if (calls === 2) return 1_100;
      return realNow();
    });

    const run = runCliProcess({
      invocation: { executable: 'synthetic.exe', args: [], env: {} },
      timeoutMs: 50,
      maxBuffer: 1_024,
      platform: 'win32',
    });
    fixture.close();
    const result = await run;

    expect(result.error?.message).toBe('AGENT_CLI_PROCESS_TIMEOUT');
    expect(processMocks.terminateTree).toHaveBeenCalledWith(43_001, true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it.each([
    ['stdout', 'AGENT_CLI_STDOUT_ERROR'],
    ['stderr', 'AGENT_CLI_STDERR_ERROR'],
  ] as const)('terminates and exactly closes after a %s stream error', async (streamName, expectedError) => {
    const fixture = controlledChild();
    processMocks.spawn.mockReturnValue(fixture.child);
    processMocks.terminateTree.mockResolvedValue(undefined);
    let settled = false;
    const run = runCliProcess({
      invocation: { executable: 'synthetic.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
    }).then((result) => {
      settled = true;
      return result;
    });

    fixture[streamName].emit('error', new Error(`synthetic ${streamName} failure`));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    fixture.close();
    const result = await run;

    expect(result.error?.message).toContain(expectedError);
    expect(processMocks.terminateTree).toHaveBeenCalledWith(43_001, true);
    expect(fixture.stdout.listenerCount('data')).toBe(0);
    expect(fixture.stdout.listenerCount('error')).toBe(0);
    expect(fixture.stderr.listenerCount('data')).toBe(0);
    expect(fixture.stderr.listenerCount('error')).toBe(0);
    expect(fixture.child.listenerCount('error')).toBe(0);
    expect(fixture.child.listenerCount('close')).toBe(0);
  });

  it('uses direct-child fallback and reports tree-helper failure only after exact close', async () => {
    vi.useFakeTimers();
    const fixture = controlledChild();
    processMocks.spawn.mockReturnValue(fixture.child);
    processMocks.terminateTree.mockRejectedValue(new Error('synthetic helper failure'));

    const run = runCliProcess({
      invocation: { executable: 'synthetic.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
    });
    fixture.stdout.emit('error', new Error('synthetic stdout failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.kill).toHaveBeenCalledWith('SIGKILL');
    const result = await run;

    expect(result.error?.message).toBe('AGENT_CLI_PROCESS_TERMINATION_FAILED');
  });

  it('settles a spawn error with no PID only after the exact close event', async () => {
    const fixture = controlledChild();
    fixture.child['pid'] = undefined;
    processMocks.spawn.mockReturnValue(fixture.child);
    let settled = false;
    const run = runCliProcess({
      invocation: { executable: 'missing.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
    }).then((result) => {
      settled = true;
      return result;
    });

    fixture.child.emit('error', Object.assign(new Error('synthetic spawn failure'), { code: 'ENOENT' }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    fixture.close();
    const result = await run;

    expect(result.error).toMatchObject({ code: 'ENOENT', message: 'AGENT_CLI_PROCESS_ERROR: synthetic spawn failure' });
    expect(processMocks.terminateTree).not.toHaveBeenCalled();
    expect(fixture.kill).not.toHaveBeenCalled();
  });

  it('aggregates a stream error raised after abort while tree cleanup is in flight', async () => {
    const fixture = controlledChild();
    processMocks.spawn.mockReturnValue(fixture.child);
    let resolveTree = (): void => undefined;
    processMocks.terminateTree.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTree = resolve;
        }),
    );
    const controller = new AbortController();
    const run = runCliProcess({
      invocation: { executable: 'synthetic.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
      signal: controller.signal,
    });

    controller.abort();
    fixture.stderr.emit('error', new Error('late stderr failure'));
    resolveTree();
    fixture.close();
    const result = await run;

    expect(result.error?.message).toBe('AGENT_CLI_PROCESS_TERMINATION_FAILED');
    expect((result.error?.cause as AggregateError).errors).toEqual([
      expect.objectContaining({ message: 'AGENT_CLI_PROCESS_ABORTED' }),
      expect.objectContaining({ message: 'AGENT_CLI_STDERR_ERROR: late stderr failure' }),
    ]);
  });

  it('bounds and deduplicates late cleanup failures while direct-child settlement is in flight', async () => {
    const fixture = controlledChild();
    processMocks.spawn.mockReturnValue(fixture.child);
    let resolveTree = (): void => undefined;
    processMocks.terminateTree.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTree = resolve;
        }),
    );
    const controller = new AbortController();
    const run = runCliProcess({
      invocation: { executable: 'synthetic.exe', args: [], env: {} },
      timeoutMs: 10_000,
      maxBuffer: 1_024,
      platform: 'win32',
      signal: controller.signal,
    });

    controller.abort();
    for (let index = 0; index < 20; index += 1) {
      fixture.stderr.emit('error', new Error(`late cleanup ${index % 6}`));
    }
    resolveTree();
    fixture.close();
    const result = await run;
    const failures = (result.error?.cause as AggregateError).errors;

    expect(result.error?.message).toBe('AGENT_CLI_PROCESS_TERMINATION_FAILED');
    expect(failures).toHaveLength(5);
    expect(new Set(failures.map((failure) => (failure as Error).message)).size).toBe(5);
  });
});
