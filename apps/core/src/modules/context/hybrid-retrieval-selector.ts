import type {
  ContextCandidateSelection,
  ContextCandidateSelectorPort,
  ContextSelectionPolicy,
  LiveRetrievalVectorState,
  PreRerankCandidateSelection,
} from './context-contract.js';
import type { ContextWorkerPool, RetrievalWorkerSelectionInput } from './context-worker-pool.js';
import type { EmbeddingQueryStage } from './embedding-query-stage.js';
import { evidenceAnswerRetrievalMode } from './evidence-answer-contract.js';
import type { RerankerStage } from './reranker-stage.js';
import { extractRetrievalTerms, RETRIEVAL_QUERY_MAX_CHARS } from './retrieval-terms.js';

const QUERY_CHILD_RESERVE_MS = 250;

type RetrievalWorkerPort = Pick<ContextWorkerPool, 'select' | 'selectPair' | 'recheck' | 'close'>;
type EmbeddingQueryPort = Pick<EmbeddingQueryStage, 'prepare'>;
type RerankerPort = Pick<RerankerStage, 'rerank' | 'skip'>;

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
    const vector =
      input.route === 'LEXICAL_ONLY'
        ? { state: 'DISABLED_POLICY' as const, prepared: null }
        : await this.prepareVector(input.queryText, input.deadlineMs, input.signal, undefined, input.embeddingAttempt);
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
      weightMode: input.weightMode ?? 'EQUAL',
    } satisfies RetrievalWorkerSelectionInput;
    const selection = await this.dependencies.worker.select(workerInput);
    if (input.route === 'LEXICAL_ONLY' || input.route === 'HYBRID_NO_RERANK') {
      return this.dependencies.reranker.skip(selection);
    }
    return this.rerank(workerInput, selection, input.queryText, input.signal, undefined, input.rerankAttempt);
  }

  async selectWorkshop(input: Parameters<ContextCandidateSelectorPort['selectWorkshop']>[0]): Promise<ContextCandidateSelection> {
    const workerInput = {
      consumer: 'WORKSHOP_ANALYSIS',
      userId: input.userId,
      executionId: input.executionId,
      inputCutDigest: input.inputCutDigest,
      permissionId: input.permissionId,
      permissionGeneration: input.permissionGeneration,
      terms: input.terms,
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: 'DISABLED_POLICY',
      vectorQuery: null,
      weightMode: 'EQUAL',
    } as const satisfies RetrievalWorkerSelectionInput;
    return this.dependencies.reranker.skip(await this.dependencies.worker.select(workerInput));
  }

  async selectPair(
    input: Parameters<ContextCandidateSelectorPort['selectPair']>[0],
  ): Promise<readonly [PreRerankCandidateSelection, PreRerankCandidateSelection]> {
    const needsVector = input.arms.some((arm) => arm.route !== 'LEXICAL_ONLY');
    const vector = needsVector
      ? await this.prepareVector(input.queryText, input.deadlineMs, input.signal, input.purpose, input.embeddingAttempt)
      : { state: 'DISABLED_POLICY' as const, prepared: null };
    const workerInput = {
      consumer: 'CONTEXT',
      userId: input.userId,
      agentRegistrationId: input.agentRegistrationId,
      contextPermissionGeneration: input.contextPermissionGeneration,
      terms: input.terms,
      evaluatedAtMs: this.dependencies.wallNowMs(),
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: vector.state,
      vectorQuery: vector.prepared,
      arms: input.arms.map((arm) => ({ weightMode: arm.weightMode, vectorEnabled: arm.route !== 'LEXICAL_ONLY' })) as [
        { weightMode: ContextSelectionPolicy['weightMode']; vectorEnabled: boolean },
        { weightMode: ContextSelectionPolicy['weightMode']; vectorEnabled: boolean },
      ],
    } as const;
    return this.dependencies.worker.selectPair(workerInput);
  }

  async rerankEvaluationArm(input: Parameters<ContextCandidateSelectorPort['rerankEvaluationArm']>[0]): Promise<ContextCandidateSelection> {
    const recheckEligibility = () =>
      this.dependencies.worker.recheck({
        consumer: 'CONTEXT',
        userId: input.userId,
        agentRegistrationId: input.agentRegistrationId,
        contextPermissionGeneration: input.contextPermissionGeneration,
        selection: input.selection,
        recheckedAtMs: this.dependencies.wallNowMs(),
        deadlineMs: input.deadlineMs,
        exactCutOnly: true,
      });
    if (input.route !== 'CURRENT') {
      if (!(await recheckEligibility())) throw new Error('CONTEXT_EVALUATION_CUT_STALE');
      return this.dependencies.reranker.skip(input.selection);
    }
    const result = await this.dependencies.reranker.rerank({
      selection: input.selection,
      queryText: input.queryText,
      deadlineMs: input.deadlineMs,
      signal: input.signal,
      purpose: 'EVOLUTION_EVALUATION',
      attempt: input.attempt,
      recheckEligibility,
    });
    evidenceAnswerRetrievalMode(result.retrievalTrace);
    return result;
  }

  async search(input: {
    readonly userId: string;
    readonly queryText: string;
    readonly evaluatedAtMs: number;
    readonly limit: number;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
  }): Promise<ContextCandidateSelection> {
    const queryText = input.queryText.slice(0, RETRIEVAL_QUERY_MAX_CHARS);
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

  private async prepareVector(
    queryText: string,
    deadlineMs: number,
    signal: AbortSignal,
    purpose?: 'EVOLUTION_EVALUATION',
    attempt?: Parameters<EmbeddingQueryPort['prepare']>[0]['attempt'],
  ) {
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
      ...(purpose === undefined ? {} : { purpose }),
      ...(attempt === undefined ? {} : { attempt }),
    });
  }

  private async rerank(
    workerInput: RetrievalWorkerSelectionInput,
    selection: Parameters<RerankerPort['rerank']>[0]['selection'],
    queryText: string,
    signal: AbortSignal,
    purpose?: 'EVOLUTION_EVALUATION',
    attempt?: Parameters<RerankerPort['rerank']>[0]['attempt'],
  ): ReturnType<RerankerPort['rerank']> {
    const reranked = await this.dependencies.reranker.rerank({
      selection,
      queryText,
      deadlineMs: workerInput.deadlineMs,
      signal,
      ...(purpose === undefined ? {} : { purpose }),
      ...(attempt === undefined ? {} : { attempt }),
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
    evidenceAnswerRetrievalMode(reranked.retrievalTrace);
    return reranked;
  }
}
