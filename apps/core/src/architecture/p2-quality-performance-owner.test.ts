import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { type HiveStartupPollingClock, waitForHiveCurrentWithinBudget } from '../../performance/read-model-performance-runtime.js';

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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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
