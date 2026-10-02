import { buildTaskQuery } from './task-query.js';
import type { CognitionReadPort } from '../cognition/cognition-contract.js';
import { hasClearRetrievalTarget, lexicalCutCoversTask } from './retrieval-shortcut.js';
import { ContextIndexStale } from './context-contract.js';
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
import { extractRetrievalTerms } from './retrieval-terms.js';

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
      readonly cognition: CognitionReadPort;
      readonly embeddingQuery: EmbeddingQueryPort;
      readonly reranker: RerankerPort;
      readonly deadlineNowMs: () => number;
      readonly wallNowMs: () => number;
    },
  ) {}

  async select(input: Parameters<ContextCandidateSelectorPort['select']>[0]): Promise<ContextCandidateSelection> {
    const localInput = {
      consumer: 'CONTEXT' as const,
      userId: input.userId,
      agentRegistrationId: input.agentRegistrationId,
      contextPermissionGeneration: input.contextPermissionGeneration,
      terms: input.terms,
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: 'DISABLED_POLICY' as const,
      vectorQuery: null,
      weightMode: input.weightMode ?? 'EQUAL',
    } satisfies RetrievalWorkerSelectionInput;
    let local: PreRerankCandidateSelection | null = null;
    if (input.route !== 'LEXICAL_ONLY' && input.route !== 'HYBRID_NO_RERANK' && hasClearRetrievalTarget(input.queryText, input.taskQuery)) {
      local = await this.dependencies.worker.select(localInput);
      if (this.localCutCovers(input.queryText, local, input.limit, input.taskQuery)) {
        if (!(await this.recheck(localInput, local))) throw new ContextIndexStale();
        return this.checkedSkip(local);
      }
    }
    const vector =
      input.route === 'LEXICAL_ONLY'
        ? { state: 'DISABLED_POLICY' as const, prepared: null }
        : await this.prepareVector(input.queryText, input.deadlineMs, input.signal, undefined, input.embeddingAttempt, input.sourceIds);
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
    const selection =
      local !== null && vector.prepared === null ? this.withDisabledVector(local, vector.state) : await this.dependencies.worker.select(workerInput);
    if (local !== null && vector.prepared === null && !(await this.recheck(workerInput, selection))) throw new ContextIndexStale();
    if (input.route === 'LEXICAL_ONLY' || input.route === 'HYBRID_NO_RERANK') {
      return this.checkedSkip(selection);
    }
    return this.rerank(workerInput, selection, input.queryText, input.signal, undefined, input.rerankAttempt, input.sourceIds);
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
    const evaluatedAtMs = this.dependencies.wallNowMs();
    const local =
      hasClearRetrievalTarget(input.queryText, input.taskQuery) && input.arms.some((arm) => arm.route === 'CURRENT')
        ? await this.dependencies.worker.selectPair({
            consumer: 'CONTEXT',
            userId: input.userId,
            agentRegistrationId: input.agentRegistrationId,
            contextPermissionGeneration: input.contextPermissionGeneration,
            terms: input.terms,
            evaluatedAtMs,
            limit: input.limit,
            deadlineMs: input.deadlineMs,
            vectorState: 'DISABLED_POLICY',
            vectorQuery: null,
            arms: input.arms.map((arm) => ({ weightMode: arm.weightMode, vectorEnabled: false })) as [
              { weightMode: ContextSelectionPolicy['weightMode']; vectorEnabled: boolean },
              { weightMode: ContextSelectionPolicy['weightMode']; vectorEnabled: boolean },
            ],
          })
        : null;
    const vectorEnabled = input.arms.map(
      (arm, index) =>
        arm.route !== 'LEXICAL_ONLY' &&
        !(arm.route === 'CURRENT' && local !== null && this.localCutCovers(input.queryText, local[index]!, input.limit, input.taskQuery)),
    );
    const needsVector = vectorEnabled.some(Boolean);
    if (!needsVector && local !== null) return local;
    const vector = needsVector
      ? await this.prepareVector(input.queryText, input.deadlineMs, input.signal, input.purpose, input.embeddingAttempt, input.sourceIds)
      : { state: 'DISABLED_POLICY' as const, prepared: null };
    if (local !== null && vector.prepared === null) {
      return [
        this.withDisabledVector(local[0], vectorEnabled[0] ? vector.state : 'DISABLED_POLICY'),
        this.withDisabledVector(local[1], vectorEnabled[1] ? vector.state : 'DISABLED_POLICY'),
      ];
    }
    const workerInput = {
      consumer: 'CONTEXT',
      userId: input.userId,
      agentRegistrationId: input.agentRegistrationId,
      contextPermissionGeneration: input.contextPermissionGeneration,
      terms: input.terms,
      evaluatedAtMs,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: vector.state,
      vectorQuery: vector.prepared,
      arms: input.arms.map((arm, index) => ({ weightMode: arm.weightMode, vectorEnabled: vectorEnabled[index]! })) as [
        { weightMode: ContextSelectionPolicy['weightMode']; vectorEnabled: boolean },
        { weightMode: ContextSelectionPolicy['weightMode']; vectorEnabled: boolean },
      ],
    } as const;
    const pair = await this.dependencies.worker.selectPair(workerInput);
    if (
      local !== null &&
      input.arms.some(
        (arm, index) =>
          arm.route === 'CURRENT' && !vectorEnabled[index] && pair[index]!.retrievalTrace.eligibilityDigest !== local[index]!.retrievalTrace.eligibilityDigest,
      )
    )
      throw new ContextIndexStale();
    return pair;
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
      ...(input.sourceIds === undefined ? {} : { sourceIds: input.sourceIds }),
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
    const queryText = buildTaskQuery(input.queryText).text;
    const localInput = {
      consumer: 'GLOBAL_SEARCH' as const,
      userId: input.userId,
      terms: extractRetrievalTerms(queryText),
      evaluatedAtMs: input.evaluatedAtMs,
      limit: input.limit,
      deadlineMs: input.deadlineMs,
      vectorState: 'DISABLED_POLICY' as const,
      vectorQuery: null,
    } satisfies RetrievalWorkerSelectionInput;
    let local: PreRerankCandidateSelection | null = null;
    if (hasClearRetrievalTarget(queryText)) {
      local = await this.dependencies.worker.select(localInput);
      if (this.localCutCovers(queryText, local, input.limit)) {
        if (!(await this.recheck(localInput, local))) throw new ContextIndexStale();
        return this.checkedSkip(local);
      }
    }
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
    const selection =
      local !== null && vector.prepared === null ? this.withDisabledVector(local, vector.state) : await this.dependencies.worker.select(workerInput);
    if (local !== null && vector.prepared === null && !(await this.recheck(workerInput, selection))) throw new ContextIndexStale();
    return this.rerank(workerInput, selection, queryText, input.signal);
  }

  close(): Promise<void> {
    return this.dependencies.worker.close();
  }

  private localCutCovers(queryText: string, selection: PreRerankCandidateSelection, limit: number, taskQuery?: import('./task-query.js').TaskQuery): boolean {
    return lexicalCutCoversTask(
      queryText,
      selection,
      this.dependencies.cognition.readCurrent(selection.candidateRefs.map((ref) => ref.revisionId)),
      limit,
      taskQuery,
    );
  }

  private withDisabledVector(selection: PreRerankCandidateSelection, state: LiveRetrievalVectorState): PreRerankCandidateSelection {
    if (state === 'USED' || selection.retrievalTrace.vectorReceipt !== null || selection.retrievalTrace.vectorCandidateCount !== 0)
      throw new ContextIndexStale();
    return { ...selection, retrievalTrace: { ...selection.retrievalTrace, vectorState: state } };
  }

  private checkedSkip(selection: PreRerankCandidateSelection): ContextCandidateSelection {
    const result = this.dependencies.reranker.skip(selection);
    evidenceAnswerRetrievalMode(result.retrievalTrace);
    return result;
  }

  private recheck(workerInput: RetrievalWorkerSelectionInput, selection: PreRerankCandidateSelection): Promise<boolean> {
    if (workerInput.consumer === 'WORKSHOP_ANALYSIS') throw new Error('WORKSHOP_SHORTCUT_UNSUPPORTED');
    return this.dependencies.worker.recheck({
      ...workerInput,
      selection,
      recheckedAtMs: this.dependencies.wallNowMs(),
    });
  }

  private async prepareVector(
    queryText: string,
    deadlineMs: number,
    signal: AbortSignal,
    purpose?: 'EVOLUTION_EVALUATION',
    attempt?: Parameters<EmbeddingQueryPort['prepare']>[0]['attempt'],
    sourceIds?: readonly string[],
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
      ...(sourceIds === undefined ? {} : { sourceIds }),
    });
  }

  private async rerank(
    workerInput: RetrievalWorkerSelectionInput,
    selection: Parameters<RerankerPort['rerank']>[0]['selection'],
    queryText: string,
    signal: AbortSignal,
    purpose?: 'EVOLUTION_EVALUATION',
    attempt?: Parameters<RerankerPort['rerank']>[0]['attempt'],
    sourceIds?: readonly string[],
  ): ReturnType<RerankerPort['rerank']> {
    const reranked = await this.dependencies.reranker.rerank({
      selection,
      queryText,
      deadlineMs: workerInput.deadlineMs,
      signal,
      ...(purpose === undefined ? {} : { purpose }),
      ...(attempt === undefined ? {} : { attempt }),
      ...(sourceIds === undefined ? {} : { sourceIds }),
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
