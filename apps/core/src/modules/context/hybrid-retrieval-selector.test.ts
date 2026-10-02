import { buildTaskQuery } from './task-query.js';
import { describe, expect, it, vi } from 'vitest';
import type { ContextCandidateSelection, PreRerankCandidateSelection } from './context-contract.js';
import { HybridRetrievalSelector } from './hybrid-retrieval-selector.js';
import { extractRetrievalTerms, RETRIEVAL_TERM_MAX_CHARS } from './retrieval-terms.js';
import { revision } from './global-context-fixtures.js';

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

const skip = (selection: PreRerankCandidateSelection): ContextCandidateSelection => ({
  ...selection,
  retrievalTrace: { ...selection.retrievalTrace, rerankCandidateCount: 0, rerankState: 'DISABLED_POLICY', rerankReceipt: null },
});
const selectPair = async () => [preRerankSelection(), preRerankSelection()] as const;

describe('HybridRetrievalSelector shared Reranker composition', () => {
  it.each([
    ['exact entity', 'nebula-7', {}, true],
    ['covered negation and date', 'nebula-7 not before 2026-09-17', {}, true],
    ['missing time constraint', 'nebula-7 not before 2026-09-18', {}, false],
    ['unresolved conflict', 'nebula-7', { conflictNotice: 'CONFLICTING_CURRENT_COGNITION' as const }, false],
    ['missing provenance', 'nebula-7', { provenanceHealth: 'MISSING' as const }, false],
  ])('checks %s in the canonical local cut before deciding remote work', async (_name, queryText, overrides, shortcut) => {
    const local = preRerankSelection();
    const item = revision('revision-1', {
      cognitionId: 'cognition-1',
      type: 'WorldClaim',
      statement: 'nebula-7 must not deploy before 2026-09-17',
      ...overrides,
    });
    const prepare = vi.fn(async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }));
    const workerSelect = vi.fn(async () => local);
    const recheck = vi.fn(async () => true);
    const selector = new HybridRetrievalSelector({
      cognition: { readCurrent: () => [item] },
      worker: { select: workerSelect, selectPair, recheck, close: async () => undefined },
      embeddingQuery: { prepare },
      reranker: { skip, rerank: async ({ selection }) => skip(selection) },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });
    const result = await selector.select({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      queryText,
      terms: extractRetrievalTerms(queryText),
      evaluatedAtMs: 10,
      limit: 20,
      deadlineMs: 1000,
      signal: new AbortController().signal,
    });
    expect(result.candidateRefs).toEqual(local.candidateRefs);
    expect(prepare).toHaveBeenCalledTimes(shortcut ? 0 : 1);
    expect(workerSelect).toHaveBeenCalledTimes(1);
    if (shortcut) expect(recheck).toHaveBeenCalledTimes(1);
  });

  it('refuses a lexical shortcut whose final owner cut became stale', async () => {
    const selector = new HybridRetrievalSelector({
      cognition: { readCurrent: () => [revision('revision-1', { cognitionId: 'cognition-1', statement: 'nebula-7', type: 'WorldClaim' })] },
      worker: { select: async () => preRerankSelection(), selectPair, recheck: async () => false, close: async () => undefined },
      embeddingQuery: {
        prepare: async () => {
          throw new Error('unexpected egress');
        },
      },
      reranker: {
        skip,
        rerank: async () => {
          throw new Error('unexpected egress');
        },
      },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });
    await expect(
      selector.search({ userId: 'user-1', queryText: 'nebula-7', evaluatedAtMs: 10, limit: 20, deadlineMs: 1000, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: 'CONTEXT_INDEX_STALE' });
  });
  it('prepares one query embedding and sends both policy arms through one worker snapshot', async () => {
    const prepare = vi.fn(async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }));
    const workerPair = vi.fn(selectPair);
    const rerank = vi.fn(async ({ selection }: { selection: PreRerankCandidateSelection }) => ({
      ...selection,
      retrievalTrace: { ...selection.retrievalTrace, rerankCandidateCount: 0, rerankState: 'DISABLED_PROFILE' as const, rerankReceipt: null },
    }));
    const selector = new HybridRetrievalSelector({
      cognition: { readCurrent: () => [] },
      worker: { select: async () => preRerankSelection(), selectPair: workerPair, recheck: async () => true, close: async () => undefined },
      embeddingQuery: { prepare },
      reranker: { rerank, skip },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });

    const [baseline, candidate] = await selector.selectPair({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      queryText: 'same question',
      terms: ['same', 'question'],
      limit: 20,
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      purpose: 'EVOLUTION_EVALUATION',
      embeddingAttempt: { beforeSend: vi.fn(), settle: vi.fn() },
      arms: [
        { weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 },
        { weightMode: 'VECTOR_HEAVY', route: 'HYBRID_NO_RERANK', optionalBudgetPercent: 100 },
      ],
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(workerPair).toHaveBeenCalledTimes(1);
    expect(workerPair).toHaveBeenCalledWith(
      expect.objectContaining({
        arms: [
          { weightMode: 'EQUAL', vectorEnabled: false },
          { weightMode: 'VECTOR_HEAVY', vectorEnabled: false },
        ],
      }),
    );
    expect(rerank).not.toHaveBeenCalled();
    expect(baseline.retrievalTrace.eligibilityDigest).toBe(candidate.retrievalTrace.eligibilityDigest);
    const attempt = { beforeSend: vi.fn(), settle: vi.fn() };
    await selector.rerankEvaluationArm({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      queryText: 'same question',
      selection: baseline,
      route: 'CURRENT',
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      attempt,
    });
    expect(rerank).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'EVOLUTION_EVALUATION', attempt, selection: baseline }));
    await selector.rerankEvaluationArm({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      queryText: 'same question',
      selection: candidate,
      route: 'HYBRID_NO_RERANK',
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      attempt,
    });
    expect(rerank).toHaveBeenCalledTimes(1);
  });

  it.each(['LEXICAL_ONLY', 'HYBRID_NO_RERANK'] as const)('keeps %s on the same worker without invoking disabled remote stages', async (route) => {
    const prepare = vi.fn(async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }));
    const workerSelect = vi.fn(async () => preRerankSelection());
    const rerank = vi.fn(async ({ selection }: { selection: PreRerankCandidateSelection }) => skip(selection));
    const selector = new HybridRetrievalSelector({
      cognition: { readCurrent: () => [] },
      worker: { select: workerSelect, selectPair, recheck: async () => true, close: async () => undefined },
      embeddingQuery: { prepare },
      reranker: { rerank, skip },
      deadlineNowMs: () => 0,
      wallNowMs: () => 100,
    });

    const result = await selector.select({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      contextPermissionGeneration: 1,
      queryText: 'context query',
      terms: ['context'],
      evaluatedAtMs: 10,
      limit: 20,
      deadlineMs: 1_000,
      signal: new AbortController().signal,
      route,
      weightMode: 'VECTOR_HEAVY',
    });

    expect(workerSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        consumer: 'CONTEXT',
        weightMode: 'VECTOR_HEAVY',
        vectorState: route === 'LEXICAL_ONLY' ? 'DISABLED_POLICY' : 'DISABLED_INDEX',
      }),
    );
    expect(prepare).toHaveBeenCalledTimes(route === 'LEXICAL_ONLY' ? 0 : 1);
    expect(rerank).not.toHaveBeenCalled();
    expect(result.retrievalTrace.rerankState).toBe('DISABLED_POLICY');
  });

  it('rejects an unreachable relation-used mode from the selector boundary', async () => {
    const unreachable = preRerankSelection();
    const selector = new HybridRetrievalSelector({
      cognition: { readCurrent: () => [] },
      worker: {
        select: async () => ({
          ...unreachable,
          retrievalTrace: {
            ...unreachable.retrievalTrace,
            lexicalState: 'NOT_USED_EMPTY_QUERY',
            relationState: 'USED',
          },
        }),
        selectPair,
        recheck: async () => true,
        close: async () => undefined,
      },
      embeddingQuery: { prepare: async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }) },
      reranker: {
        skip,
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
      cognition: { readCurrent: () => [] },
      worker: { select: workerSelect, selectPair, recheck: async () => true, close: async () => undefined },
      embeddingQuery: { prepare: async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }) },
      reranker: {
        skip,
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
    expect(terms).toEqual(extractRetrievalTerms(buildTaskQuery(queryText).text));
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
      cognition: { readCurrent: () => [] },
      worker: {
        select: async () => preRerankSelection(),
        selectPair,
        recheck: async () => true,
        close: async () => undefined,
      },
      embeddingQuery: { prepare },
      reranker: { rerank, skip },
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
      cognition: { readCurrent: () => [] },
      worker: { select: workerSelect, selectPair, recheck: workerRecheck, close: async () => undefined },
      embeddingQuery: {
        prepare: async () => ({ state: 'DISABLED_INDEX' as const, prepared: null }),
      },
      reranker: { rerank, skip },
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
    expect(workerSelect).toHaveBeenCalledTimes(2);
    expect(rerank).toHaveBeenNthCalledWith(1, expect.objectContaining({ queryText: 'context query' }));
    expect(rerank).toHaveBeenNthCalledWith(2, expect.objectContaining({ queryText: 'search query' }));
    expect(workerRecheck).toHaveBeenNthCalledWith(1, expect.objectContaining({ consumer: 'CONTEXT' }));
    expect(workerRecheck).toHaveBeenNthCalledWith(2, expect.objectContaining({ consumer: 'CONTEXT' }));
    expect(workerRecheck).toHaveBeenNthCalledWith(3, expect.objectContaining({ consumer: 'GLOBAL_SEARCH' }));
    expect(workerRecheck).toHaveBeenCalledTimes(4);
  });
});

it('does not repeat the lexical SQL cut when vector admission is unavailable, and refuses stale reuse before reranking', async () => {
  const select = vi.fn(async () => preRerankSelection());
  const rerank = vi.fn(async ({ selection }: { selection: PreRerankCandidateSelection }) => skip(selection));
  const selector = new HybridRetrievalSelector({
    cognition: { readCurrent: () => [] },
    worker: { select, selectPair, recheck: async () => false, close: async () => undefined },
    embeddingQuery: { prepare: async () => ({ state: 'DISABLED_PERMISSION' as const, prepared: null }) },
    reranker: { skip, rerank },
    deadlineNowMs: () => 0,
    wallNowMs: () => 100,
  });
  await expect(
    selector.search({ userId: 'user', queryText: 'nebula-7', evaluatedAtMs: 10, limit: 20, deadlineMs: 1000, signal: new AbortController().signal }),
  ).rejects.toMatchObject({ code: 'CONTEXT_INDEX_STALE' });
  expect(select).toHaveBeenCalledOnce();
  expect(rerank).not.toHaveBeenCalled();
});
