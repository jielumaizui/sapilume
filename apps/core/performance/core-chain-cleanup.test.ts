import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { PerformanceCore } from './core-chain-performance-fixture.js';

vi.mock('./core-chain-performance-fixture.js', () => ({ settlePerformanceMaintenance: async () => undefined }));
vi.mock('./process-memory.js', () => ({ childProcessesByCommandFragment: () => [{ pid: 123 }], residentBytes: async () => 0 }));

let metrics: typeof import('./core-chain-metrics.js');
const root = mkdtempSync(join(tmpdir(), 'sapilume-chain-failure-'));
const output = join(root, 'segment.json');
beforeAll(async () => {
  for (const [key, value] of Object.entries({
    SAPILUME_PERF_CELL: 'R01',
    SAPILUME_PERF_OUTPUT: output,
    SAPILUME_PERF_SEGMENT: 'A1',
    SAPILUME_PERF_SAMPLES: '1',
    SAPILUME_PERF_WARMUPS: '0',
    SAPILUME_PERF_BLOCK: '0',
  }))
    vi.stubEnv(key, value);
  metrics = await import('./core-chain-metrics.js');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(output, { force: true });
  rmSync(output + '.samples.jsonl', { force: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fixture(failure: unknown) {
  const db = { get: () => ({ count: 0, n: 0 }), all: () => [], run: () => ({ changes: 0 }), transaction: (operation: () => unknown) => operation() };
  const context = { prepare: async () => undefined, commit: () => undefined };
  const cognition = { executeClaim: async () => undefined };
  return {
    core: {
      stack: {
        db,
        context,
        cognition,
        cognitionLexicalIndex: { projectionStatus: () => ({ state: 'CURRENT' }) },
        durableWorkRunner: { start: () => undefined },
      },
    },
    agents: [
      {
        agentType: 'codex',
        native: {},
        secret: 'synthetic',
        connector: {
          deliverContext: async () => {
            throw failure;
          },
        },
      },
    ],
    transportCalls: [],
  } as unknown as PerformanceCore;
}

it.each([undefined, null, false, 0, ''])('writes FAILED and preserves a retrieval rejection of %s', async (failure) => {
  const core = fixture(failure);
  const before = core.core.stack.context.prepare;
  await expect(metrics.measureRetrievalSegment(core, 5)).rejects.toBe(failure);
  expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ status: 'FAILED', failureKind: 'OTHER', samples: [] });
  expect(core.core.stack.context.prepare).toBe(before);
});

it('restores later Context spies even when the first restoration fails', () => {
  const core = fixture(null);
  const original = core.core.stack.context.prepare;
  const observer = metrics.observeContext(core);
  const spy = vi.mocked(core.core.stack.context.commit);
  const restore = spy.mockRestore;
  spy.mockRestore = () => {
    throw undefined;
  };
  try {
    let caught = false;
    try {
      observer.close();
    } catch (error) {
      caught = true;
      expect(error).toBeUndefined();
    }
    expect(caught).toBe(true);
    expect(core.core.stack.context.prepare).toBe(original);
  } finally {
    restore();
  }
});

it('restores database spies even when the execution observer restoration fails', () => {
  const core = fixture(null);
  const original = core.core.stack.db.run;
  const observer = metrics.observeChainCommits(core);
  const spy = vi.mocked(core.core.stack.cognition.executeClaim);
  const restore = spy.mockRestore;
  spy.mockRestore = () => {
    throw new Error('restore failed');
  };
  try {
    expect(() => observer.close()).toThrow('restore failed');
    expect(core.core.stack.db.run).toBe(original);
    expect(vi.isMockFunction(core.core.stack.db.transaction)).toBe(false);
  } finally {
    restore();
  }
});
