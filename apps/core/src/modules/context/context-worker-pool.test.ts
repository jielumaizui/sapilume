import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextDeadlineExceeded, ContextSelectionUnavailable } from './context-contract.js';
import { ContextWorkerPool } from './context-worker-pool.js';
import { extractRetrievalTerms } from './retrieval-terms.js';

const workerEntryPath = fileURLToPath(new URL('../../../test-fixtures/context-worker-fixture.mjs', import.meta.url));
const pools: ContextWorkerPool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

function createPool(): ContextWorkerPool {
  const pool = new ContextWorkerPool({
    databasePath: 'fixture',
    workerEntryPath,
    defaultSize: 1,
    maxSize: 1,
  });
  pools.push(pool);
  return pool;
}

function request(pool: ContextWorkerPool, mode: string | readonly string[], remainingMs = 1_000) {
  return pool.select({
    consumer: 'CONTEXT',
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    contextPermissionGeneration: 1,
    terms: typeof mode === 'string' ? [mode] : mode,
    evaluatedAtMs: Date.now(),
    limit: 20,
    deadlineMs: performance.now() + remainingMs,
    vectorState: 'DISABLED_INDEX',
    vectorQuery: null,
  });
}

describe('Context worker pool', () => {
  it('terminates fixture work when retrieval also includes working-directory terms', async () => {
    const pool = createPool();
    await expect(request(pool, 'ready')).resolves.toMatchObject({ cognitionWatermark: '7' });
    const terms = extractRetrievalTerms('slow /synthetic/performance');
    await expect(request(pool, terms, 100)).rejects.toBeInstanceOf(ContextDeadlineExceeded);
    await expect(request(pool, 'ready')).resolves.toMatchObject({ cognitionWatermark: '7' });
  });

  it('terminates CPU-bound work at the absolute deadline', async () => {
    const pool = createPool();
    await expect(request(pool, 'slow', 100)).rejects.toBeInstanceOf(ContextDeadlineExceeded);
    await expect(request(pool, 'ready')).resolves.toMatchObject({ cognitionWatermark: '7' });
  });

  it('rejects excess work instead of queueing or falling back to the main thread', async () => {
    const pool = createPool();
    const occupied = request(pool, 'slow', 100);
    await expect(request(pool, 'ready')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await expect(occupied).rejects.toBeInstanceOf(ContextDeadlineExceeded);
  });

  it('discards stale IPC before accepting the matching response', async () => {
    await expect(request(createPool(), 'stale-first')).resolves.toEqual({
      cognitionWatermark: '7',
      contextWatermark: 11,
      candidateRefs: [{ revisionId: 'revision-1', cognitionId: 'cognition-1' }],
      candidateRanks: [],
      protectedCount: 0,
      retrievalTrace: {
        evaluatedAtMs: expect.any(Number),
        cognitionWatermark: '7',
        contextWatermark: 11,
        eligibilityDigest: '0'.repeat(64),
        deletionGeneration: 0,
        rejectionCounts: {
          DELIVERY_DENIED: 0,
          INFLUENCE_NOT_RETRIEVAL: 0,
          NOT_YET_EFFECTIVE: 0,
          TEMPORALLY_EXPIRED: 0,
        },
        eligibleCount: 1,
        lexicalCandidateCount: 1,
        lexicalState: 'USED',
        vectorCandidateCount: 0,
        vectorState: 'DISABLED_INDEX',
        vectorReceipt: null,
        relationCandidateCount: 0,
        relationState: 'NOT_USED_NO_MATCHES',
      },
    });
  });

  it('replenishes the warm pool after a child exits', async () => {
    const pool = createPool();
    await expect(request(pool, 'crash')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(request(pool, 'ready')).resolves.toMatchObject({
      cognitionWatermark: '7',
      contextWatermark: 11,
    });
  });

  it.each(['malformed', 'oversize'])('retires a faulty child on %s IPC', async (mode) => {
    const pool = createPool();
    await expect(request(pool, mode)).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(request(pool, 'ready')).resolves.toMatchObject({ cognitionWatermark: '7' });
  });

  it('rejects a child response that claims vector execution without its exact receipt', async () => {
    await expect(request(createPool(), 'used-without-receipt')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
  });

  it('stops replenishing after consecutive startup exits instead of entering a crash loop', async () => {
    const pool = new ContextWorkerPool({
      databasePath: 'fixture',
      workerEntryPath: fileURLToPath(new URL('../../../test-fixtures/missing-context-worker.mjs', import.meta.url)),
      defaultSize: 1,
      maxSize: 1,
    });
    pools.push(pool);
    pool.start();
    await new Promise((resolve) => setTimeout(resolve, 150));

    await expect(request(pool, 'ready')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(request(pool, 'ready')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
  });

  it('allows one request-bounded recovery probe after the crash-loop backoff', async () => {
    const pool = createPool();
    await expect(request(pool, 'crash')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await expect(request(pool, 'crash')).rejects.toBeInstanceOf(ContextSelectionUnavailable);
    await expect(request(pool, 'ready')).rejects.toBeInstanceOf(ContextSelectionUnavailable);

    await new Promise((resolve) => setTimeout(resolve, 110));
    await expect(request(pool, 'ready')).resolves.toMatchObject({ cognitionWatermark: '7' });
  });
});
