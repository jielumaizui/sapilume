import type { ContextCandidateSelection, ContextCandidateSelectorPort, LiveRetrievalVectorState } from './context-contract.js';
import type { EmbeddingQueryStage } from './embedding-query-stage.js';
import type { ContextWorkerPool } from './context-worker-pool.js';
import type { RetrievalWorkerSelectionInput } from './context-worker-pool.js';
import type { RerankerStage } from './reranker-stage.js';

const QUERY_CHILD_RESERVE_MS = 250;
const MAX_QUERY_CHARS = 1200;
const MAX_QUERY_TERMS = 12;

export interface GlobalSearchSelection {
  readonly selection: ContextCandidateSelection;
}

type RetrievalWorkerPort = Pick<ContextWorkerPool, 'select' | 'recheck' | 'close'>;
type EmbeddingQueryPort = Pick<EmbeddingQueryStage, 'prepare'>;
type RerankerPort = Pick<RerankerStage, 'rerank'>;

/** One Context-owned selector composition for Context and local global Search.
 * Remote query embedding is an optional child stage; all eligibility and both
 * local score lanes execute in the bounded readonly child. */
export class HybridRetrievalSelector implements ContextCandidateSelectorPort {
  constructor(
    private readonly dependencies: {
      readonly worker: RetrievalWorkerPort;
      readonly embeddingQuery: EmbeddingQueryPort;
      readonly reranker: RerankerPort;
      readonly deadlineNowMs: () => number;
      readonly wallNowMs: () => number;
    },
  ) {}

  async select(input: Parameters<ContextCandidateSelectorPort['select']>[0]): Promise<ContextCandidateSelection> {
    const vector = await this.prepareVector(input.queryText, input.deadlineMs, input.signal);
    const workerInput = {
      consumer: 'CONTEXT',
      userId: input.userId,
      agentRegistrationId: input.agentRegistrationId,
      contextPermissionGeneration: input.contextPermissionGeneration,
      terms: input.terms,
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: vector.state,
      vectorQuery: vector.prepared,
    } satisfies RetrievalWorkerSelectionInput;
    return this.rerank(workerInput, await this.dependencies.worker.select(workerInput), input.queryText, input.signal);
  }

  async search(input: {
    readonly userId: string;
    readonly queryText: string;
    readonly evaluatedAtMs: number;
    readonly limit: number;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
  }): Promise<ContextCandidateSelection> {
    const queryText = input.queryText.slice(0, MAX_QUERY_CHARS);
    const vector = await this.prepareVector(queryText, input.deadlineMs, input.signal);
    const workerInput = {
      consumer: 'GLOBAL_SEARCH',
      userId: input.userId,
      terms: extractRetrievalTerms(queryText),
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: vector.state,
      vectorQuery: vector.prepared,
    } satisfies RetrievalWorkerSelectionInput;
    return this.rerank(workerInput, await this.dependencies.worker.select(workerInput), queryText, input.signal);
  }

  close(): Promise<void> {
    return this.dependencies.worker.close();
  }

  private async prepareVector(queryText: string, deadlineMs: number, signal: AbortSignal) {
    const remainingMs = deadlineMs - this.dependencies.deadlineNowMs();
    if (remainingMs <= QUERY_CHILD_RESERVE_MS) {
      return {
        state: 'DISABLED_FAILURE' as LiveRetrievalVectorState,
        prepared: null,
      };
    }
    return this.dependencies.embeddingQuery.prepare({
      queryText,
      deadlineMs: this.dependencies.wallNowMs() + remainingMs - QUERY_CHILD_RESERVE_MS,
      signal,
    });
  }

  private rerank(
    workerInput: RetrievalWorkerSelectionInput,
    selection: Parameters<RerankerPort['rerank']>[0]['selection'],
    queryText: string,
    signal: AbortSignal,
  ): ReturnType<RerankerPort['rerank']> {
    return this.dependencies.reranker.rerank({
      selection,
      queryText,
      deadlineMs: workerInput.deadlineMs,
      signal,
      recheckEligibility: () =>
        workerInput.consumer === 'CONTEXT'
          ? this.dependencies.worker.recheck({
              consumer: 'CONTEXT',
              userId: workerInput.userId,
              agentRegistrationId: workerInput.agentRegistrationId,
              contextPermissionGeneration: workerInput.contextPermissionGeneration,
              selection,
              recheckedAtMs: this.dependencies.wallNowMs(),
              deadlineMs: workerInput.deadlineMs,
            })
          : this.dependencies.worker.recheck({
              consumer: 'GLOBAL_SEARCH',
              userId: workerInput.userId,
              selection,
              recheckedAtMs: this.dependencies.wallNowMs(),
              deadlineMs: workerInput.deadlineMs,
            }),
    });
  }
}

export function extractRetrievalTerms(text: string): string[] {
  return [
    ...new Set(
      text
        .normalize('NFC')
        .toLocaleLowerCase()
        .match(/[\p{L}\p{N}_-]{2,}/gu) ?? [],
    ),
  ].slice(0, MAX_QUERY_TERMS);
}
