import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type HiveStartupPollingClock,
  type IsolatedCore,
  measureConcurrentHttp,
  waitForHiveCurrentWithinBudget,
} from '../../performance/read-model-performance-runtime.js';

type Readiness = 'CURRENT' | 'UPDATING' | 'FAILED';

function clockAt(...elapsedMilliseconds: readonly number[]): HiveStartupPollingClock {
  let index = 0;
  return {
    now: () => elapsedMilliseconds[Math.min(index++, elapsedMilliseconds.length - 1)]!,
    wait: async () => undefined,
  };
}

async function withReadinessServer(
  readiness: readonly Readiness[],
  run: (probe: { origin: string; sessionToken: string; startedAtMs: number }, requestCount: () => number) => Promise<void>,
): Promise<void> {
  let requests = 0;
  const server = createServer((_request, response) => {
    const state = readiness[Math.min(requests, readiness.length - 1)]!;
    requests += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ readModel: { readiness: state } }));
  });
  await new Promise<void>((resolve, reject) => {
    if (process.platform === 'win32') server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      if (process.platform === 'win32') server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await run({ origin: `http://127.0.0.1:${port}`, sessionToken: 'quality-performance-session', startedAtMs: 0 }, () => requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error))));
  }
}

describe('P2 Quality/Hive performance gate ownership', () => {
  it('rejects a CURRENT response that arrives after the elapsed budget', async () => {
    await withReadinessServer(['CURRENT'], async (probe, requestCount) => {
      await expect(waitForHiveCurrentWithinBudget(probe, 5_000, clockAt(5_001))).rejects.toThrow(
        'quality evaluation starved the Hive reading surface after 5001ms',
      );
      expect(requestCount()).toBe(1);
    });
  });

  it('accepts a CURRENT response that arrives within the elapsed budget', async () => {
    await withReadinessServer(['CURRENT'], async (probe, requestCount) => {
      await expect(waitForHiveCurrentWithinBudget(probe, 5_000, clockAt(4_999))).resolves.toBeUndefined();
      expect(requestCount()).toBe(1);
    });
  });

  it('preserves FAILED as a convergence failure even after the elapsed budget', async () => {
    await withReadinessServer(['FAILED'], async (probe, requestCount) => {
      await expect(waitForHiveCurrentWithinBudget(probe, 5_000, clockAt(5_001))).rejects.toThrow('Quality/Hive readiness reported FAILED');
      expect(requestCount()).toBe(1);
    });
  });

  it('rejects a read model that does not converge within the elapsed budget', async () => {
    await withReadinessServer(['UPDATING'], async (probe, requestCount) => {
      await expect(waitForHiveCurrentWithinBudget(probe, 5_000, clockAt(4_999, 5_001))).rejects.toThrow(
        'quality evaluation starved the Hive reading surface after 5001ms',
      );
      expect(requestCount()).toBe(2);
    });
  });
});

afterEach(() => vi.useRealTimers());

describe.skipIf(process.platform !== 'win32')('Windows performance sampling settlement', () => {
  it.each([false, true])('settles an in-flight RSS sample after lag startup fails (sample failure: %s)', async (sampleFails) => {
    vi.useFakeTimers();
    const primary = new Error('lag startup failed');
    const samplingError = new Error('RSS query failed');
    let resolveSample!: (value: number) => void;
    let rejectSample!: (error: Error) => void;
    const sample = new Promise<number>((resolve, reject) => {
      resolveSample = resolve;
      rejectSample = reject;
    });
    const readResidentBytes = vi.fn().mockResolvedValueOnce(100).mockReturnValueOnce(sample);
    const core: IsolatedCore = {
      child: {} as ChildProcess,
      dataDir: 'synthetic',
      origin: 'http://127.0.0.1',
      sessionToken: 'synthetic',
      csrfToken: 'synthetic',
      startedAtMs: 0,
      bindMs: 0,
      startLagMeasurement: async () => {
        throw primary;
      },
      readLagP99Ms: async () => 0,
      readResidentBytes,
      close: async () => undefined,
    };
    let settled = false;
    const outcome = measureConcurrentHttp(core, 0, 1, 1, async () => 0).then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readResidentBytes).toHaveBeenCalledTimes(2);
      expect(settled).toBe(false);
      if (sampleFails) rejectSample(samplingError);
      else resolveSample(120);
      await vi.advanceTimersByTimeAsync(10);
      const failure = await outcome;
      if (sampleFails) {
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([primary, samplingError]);
      } else expect(failure).toBe(primary);
      expect(vi.getTimerCount()).toBe(0);
      expect(readResidentBytes).toHaveBeenCalledTimes(2);
    } finally {
      resolveSample(120);
      await vi.advanceTimersByTimeAsync(10);
      await outcome;
    }
  });
});
