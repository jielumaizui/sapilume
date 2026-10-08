import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  fork: transport.fork,
}));

import { ContextWorkerPool } from './context-worker-pool.js';
import { ContextDeadlineExceeded, ContextSelectionUnavailable } from './context-contract.js';
import {
  createWindowsCoreStackLifecycle,
  retireWindowsCoreStackDatabase,
  windowsDatabaseReplacementDisposition,
} from '../../composition/windows-core-stack-lifecycle.js';

class ControlledChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn((_signal: NodeJS.Signals) => true);
  readonly send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
    callback(null);
    return true;
  });

  exit(): void {
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }

  close(): void {
    this.emit('close', this.exitCode, this.signalCode);
  }
}

const children: ControlledChild[] = [];
const pools: ContextWorkerPool[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  transport.fork.mockReset().mockImplementation(() => {
    const child = new ControlledChild();
    children.push(child);
    return child;
  });
});

afterEach(() => {
  for (const pool of pools.splice(0)) pool.shutdown();
  for (const child of children.splice(0)) child.close();
  vi.useRealTimers();
});

function pool(size = 1): ContextWorkerPool {
  const result = new ContextWorkerPool({ databasePath: 'controlled-fixture', defaultSize: size, maxSize: size, deadlineNowMs: () => Date.now() });
  pools.push(result);
  return result;
}

describe.runIf(process.platform === 'win32')('Windows Context worker retirement', () => {
  it('owns a replacement fork failure from an exit callback and retires every remaining child', async () => {
    const owner = pool(2);
    owner.start();
    const failure = new Error('controlled replacement fork failure');
    transport.fork.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => children[0]!.exit()).not.toThrow();
    expect(children[1]!.kill).toHaveBeenCalledWith('SIGTERM');
    expect(() => owner.start()).toThrow(ContextSelectionUnavailable);
    const closing = owner.close().then(
      () => null,
      (error: unknown) => error,
    );
    children[0]!.close();
    children[1]!.exit();
    children[1]!.close();
    const result = await closing;
    expect(result).toMatchObject({ errors: [failure] });
    await expect(owner.close()).rejects.toBe(result);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['timeout', 'malformed IPC'])('bounds replacements after repeated %s until a retired child closes', async (failureMode) => {
    const owner = pool();
    const select = () =>
      owner.select({
        consumer: 'GLOBAL_SEARCH',
        userId: 'user-1',
        terms: ['fixture'],
        evaluatedAtMs: Date.now(),
        limit: 1,
        deadlineMs: Date.now() + 10,
        vectorState: 'DISABLED_INDEX',
        vectorQuery: null,
      });
    for (let index = 0; index < 2; index += 1) {
      const selection = select().then(
        () => null,
        (error: unknown) => error,
      );
      if (index === 0) children[0]!.kill.mockReturnValue(false);
      if (failureMode === 'timeout') await vi.advanceTimersByTimeAsync(10);
      else children[index]!.emit('message', { malformed: true });
      expect(await selection).toBeInstanceOf(failureMode === 'timeout' ? ContextDeadlineExceeded : ContextSelectionUnavailable);
    }
    let settled = false;
    const blocked = select().then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await Promise.resolve();
      expect(children).toHaveLength(2);
      expect(settled).toBe(true);
      expect(await blocked).toBeInstanceOf(ContextSelectionUnavailable);
      children[0]!.close();
      expect(children).toHaveLength(3);
    } finally {
      const closing = owner.close();
      for (const child of children) child.close();
      await closing;
      await blocked;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps database replacement unsafe when the actual pool cannot confirm close', async () => {
    const owner = pool();
    owner.start();
    const database = {
      isOpen: true,
      drainWriteAheadLogCheckpoint: vi.fn(),
      closeRetiredWriteAheadLog: vi.fn(),
    };
    const officeClose = vi.fn(async () => undefined);
    const lifecycle = createWindowsCoreStackLifecycle({
      durableWorkRunner: { stop: async () => undefined },
      portableArchive: { stop: async () => undefined },
      humanReadableExport: { stop: async () => undefined },
      context: owner,
      officeParsePool: { close: officeClose },
      cliProcesses: { close: async () => undefined },
      database,
    } as never);
    const retiring = retireWindowsCoreStackDatabase(lifecycle, database as never);
    await vi.advanceTimersByTimeAsync(5_000);
    const receipt = await retiring;
    expect(receipt).toMatchObject({
      phase: 'CHILDREN_UNSETTLED',
      writersSettled: true,
      childProcessesSettled: false,
      databaseCloseSafe: false,
      databaseClosed: false,
      serializationSafe: false,
    });
    expect(windowsDatabaseReplacementDisposition(receipt)).toBe('FAIL_CLOSED');
    expect(officeClose).toHaveBeenCalledOnce();
    expect(database.drainWriteAheadLogCheckpoint).not.toHaveBeenCalled();
    expect(database.closeRetiredWriteAheadLog).not.toHaveBeenCalled();
  });

  it('waits for close even when exit already released service capacity', async () => {
    const owner = pool();
    owner.start();
    children[0]!.exit();
    expect(children).toHaveLength(2);
    let settled = false;
    const closing = owner.close().then(() => {
      settled = true;
    });
    children[1]!.exit();
    children[1]!.close();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    children[0]!.close();
    await closing;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the close observed before close() and clears the scheduled force kill', async () => {
    const owner = pool();
    owner.start();
    owner.shutdown();
    children[0]!.exit();
    children[0]!.close();
    await owner.close();
    await owner.close();
    expect(children[0]!.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts a confirmed close after the termination signal was already stale', async () => {
    const owner = pool();
    owner.start();
    children[0]!.kill.mockReturnValue(false);
    const closing = owner.close();
    children[0]!.exit();
    children[0]!.close();

    await closing;

    expect(children[0]!.kill.mock.calls).toEqual([['SIGTERM']]);
  });

  it('bounds missing close and preserves every kill failure across repeated close', async () => {
    const owner = pool(2);
    owner.start();
    children[0]!.kill.mockReturnValue(false);
    const denied = new Error('controlled kill denied');
    children[1]!.kill.mockImplementation(() => {
      throw denied;
    });
    const closing = owner.close().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const failure = await closing;
    expect(failure).toBeInstanceOf(AggregateError);
    const failures = (failure as AggregateError).errors as AggregateError[];
    expect(failures).toHaveLength(2);
    expect(failures[0]!.errors.map((error: Error) => error.message)).toEqual([
      'CONTEXT_WORKER_CLOSE_TIMEOUT',
      'CONTEXT_WORKER_SIGTERM_FAILED',
      'CONTEXT_WORKER_SIGKILL_FAILED',
    ]);
    expect(failures[1]!.errors).toEqual([expect.objectContaining({ message: 'CONTEXT_WORKER_CLOSE_TIMEOUT' }), denied, denied]);
    for (const child of children) expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    for (const child of children) child.close();
    await expect(owner.close()).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains at most one retiring generation and resumes only after a real close', async () => {
    const owner = pool();
    owner.start();
    children[0]!.exit();
    children[1]!.exit();
    await vi.advanceTimersByTimeAsync(100);
    owner.start();
    expect(children).toHaveLength(2);
    children[0]!.close();
    expect(children).toHaveLength(3);
    const closing = owner.close();
    children[1]!.close();
    children[2]!.exit();
    children[2]!.close();
    await closing;
  });

  it('retains the first child when the second fork fails during start', async () => {
    const owner = pool(2);
    const forkFailure = new Error('controlled second fork failure');
    transport.fork
      .mockImplementationOnce(() => {
        const child = new ControlledChild();
        children.push(child);
        return child;
      })
      .mockImplementationOnce(() => {
        throw forkFailure;
      });
    expect(() => owner.start()).toThrow(forkFailure);
    const closing = owner.close();
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM');
    children[0]!.exit();
    children[0]!.close();
    await closing;
    expect(children).toHaveLength(1);
  });

  it('settles an asynchronous spawn error through close without requiring exit', async () => {
    const owner = pool();
    owner.start();
    children[0]!.emit('error', new Error('controlled spawn error'));
    const closing = owner.close();
    children[0]!.close();
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });
});
