import { describe, expect, it, vi } from 'vitest';
import type { ContextCandidateSelection, PreRerankCandidateSelection } from './context-contract.js';
import { HybridRetrievalSelector } from './hybrid-retrieval-selector.js';
import { extractRetrievalTerms, RETRIEVAL_QUERY_MAX_CHARS, RETRIEVAL_TERM_MAX_CHARS } from './retrieval-terms.js';

const preRerankSelection = (): PreRerankCandidateSelection => ({
  cognitionWatermark: '1',
  contextWatermark: 2,
  candidateRefs: [{ cognitionId: 'cognition-1', revisionId: 'revision-1' }],
  protectedCount: 0,
  retrievalTrace: {
    evaluatedAtMs: 10,
    cognitionWatermark: '1',
    contextWatermark: 2,
    eligibilityDigest: 'a'.repeat(64),
    deletionGeneration: 0,
    eligibleCount: 1,
    rejectionCounts: {
      DELIVERY_DENIED: 0,
      INFLUENCE_NOT_RETRIEVAL: 0,
      NOT_YET_EFFECTIVE: 0,
      TEMPORALLY_EXPIRED: 0,
    },
    lexicalCandidateCount: 1,
    lexicalState: 'USED',
    vectorCandidateCount: 0,
    vectorState: 'DISABLED_INDEX',
    vectorReceipt: null,
    relationCandidateCount: 0,
    relationState: 'NOT_USED_NO_MATCHES',
  },
});

describe('HybridRetrievalSelector shared Reranker composition', () => {
  it('rejects an unreachable relation-used mode from the selector boundary', async () => {
    const unreachable = preRerankSelection();
    const selector = new HybridRetrievalSelector({
      worker: {
        select: async () => ({
          ...unreachable,
          retrievalTrace: {
            ...unreachable.retrievalTrace,
            lexicalState: 'NOT_USED_EMPTY_QUERY',
            relationState: 'USED',
          },
        }),
        recheck: async () => true,
        close: async () => undefined,
      },
      embeddingQuery: { prepare: async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }) },
      reranker: {
        rerank: async ({ selection }) => ({
          ...selection,
          retrievalTrace: { ...selection.retrievalTrace, rerankCandidateCount: 0, rerankState: 'DISABLED_PROFILE', rerankReceipt: null },
        }),
      },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });

    await expect(
      selector.search({
        userId: 'user-1',
        queryText: 'a',
        evaluatedAtMs: 10,
        limit: 20,
        deadlineMs: 1_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('unreachable Evidence Answer mode');
  });

  it('uses the shared bounded term normalization for a long global Search query', async () => {
    const queryText = '检索'.repeat(700);
    const workerInputs: Array<{ readonly terms: readonly string[] }> = [];
    const workerSelect = vi.fn(async (input: { readonly terms: readonly string[] }) => {
      workerInputs.push(input);
      return preRerankSelection();
    });
    const selector = new HybridRetrievalSelector({
      worker: { select: workerSelect, recheck: async () => true, close: async () => undefined },
      embeddingQuery: { prepare: async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }) },
      reranker: {
        rerank: async ({ selection }) => ({
          ...selection,
          retrievalTrace: { ...selection.retrievalTrace, rerankCandidateCount: 0, rerankState: 'DISABLED_PROFILE', rerankReceipt: null },
        }),
      },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });

    await selector.search({
      userId: 'user-1',
      queryText,
      evaluatedAtMs: 10,
      limit: 20,
      deadlineMs: 1_000,
      signal: new AbortController().signal,
    });

    const terms = workerInputs[0]!.terms;
    expect(terms).toEqual(extractRetrievalTerms(queryText.slice(0, RETRIEVAL_QUERY_MAX_CHARS)));
    expect(terms.every((term) => term.length <= RETRIEVAL_TERM_MAX_CHARS)).toBe(true);
  });

  it('passes one caller cancellation identity through both remote child stages', async () => {
    const signal = new AbortController().signal;
    const prepare = vi.fn(async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }));
    const rerank = vi.fn(async ({ selection }: { selection: PreRerankCandidateSelection }) => ({
      ...selection,
      retrievalTrace: {
        ...selection.retrievalTrace,
        rerankCandidateCount: 0,
        rerankState: 'DISABLED_PROFILE' as const,
        rerankReceipt: null,
      },
    }));
    const selector = new HybridRetrievalSelector({
      worker: {
        select: async () => preRerankSelection(),
        recheck: async () => true,
        close: async () => undefined,
      },
      embeddingQuery: { prepare },
      reranker: { rerank },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });

    await selector.search({
      userId: 'user-1',
      queryText: 'search query',
      evaluatedAtMs: 10,
      limit: 20,
      deadlineMs: 1_000,
      signal,
    });

    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ signal }));
    expect(rerank).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });

  it('routes both Context and global Search through the same post-worker Reranker stage', async () => {
    const workerSelect = vi.fn(async () => preRerankSelection());
    const workerRecheck = vi.fn(async () => true);
    const rerank = vi.fn(
      async ({ selection, recheckEligibility }: { selection: PreRerankCandidateSelection; recheckEligibility: () => Promise<boolean> }) =>
        ({
          ...selection,
          retrievalTrace: {
            ...selection.retrievalTrace,
            rerankCandidateCount: 0,
            rerankState: 'DISABLED_PROFILE' as const,
            rerankReceipt: null,
          },
          ...((await recheckEligibility()) ? {} : { candidateRefs: [] }),
        }) satisfies ContextCandidateSelection,
    );
    const selector = new HybridRetrievalSelector({
      worker: { select: workerSelect, recheck: workerRecheck, close: async () => undefined },
      embeddingQuery: {
        prepare: async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }),
      },
      reranker: { rerank },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });

    await selector.select({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      queryText: 'context query',
      terms: ['context'],
      evaluatedAtMs: 10,
      limit: 20,
      deadlineMs: 1_000,
      signal: new AbortController().signal,
    });
    await selector.search({
      userId: 'user-1',
      queryText: 'search query',
      evaluatedAtMs: 10,
      limit: 20,
      deadlineMs: 1_000,
      signal: new AbortController().signal,
    });

    expect(workerSelect).toHaveBeenNthCalledWith(1, expect.objectContaining({ consumer: 'CONTEXT' }));
    expect(workerSelect).toHaveBeenNthCalledWith(2, expect.objectContaining({ consumer: 'GLOBAL_SEARCH' }));
    expect(rerank).toHaveBeenNthCalledWith(1, expect.objectContaining({ queryText: 'context query' }));
    expect(rerank).toHaveBeenNthCalledWith(2, expect.objectContaining({ queryText: 'search query' }));
    expect(workerRecheck).toHaveBeenNthCalledWith(1, expect.objectContaining({ consumer: 'CONTEXT' }));
    expect(workerRecheck).toHaveBeenNthCalledWith(2, expect.objectContaining({ consumer: 'GLOBAL_SEARCH' }));
  });
});
