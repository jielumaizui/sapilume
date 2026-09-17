import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { AgentRunDeletionOperation } from '../data-lifecycle/data-lifecycle.js';
import type {
  ContextDependencies,
  ContextCandidateSelection,
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackSnapshot,
  ContextPort,
  ContextRequest,
  ContextSuggestionEvidenceIssue,
  PreparedContextPack,
} from './context-contract.js';
import { CONTEXT_RENDERER_VERSION, ContextIndexStale } from './context-contract.js';
import {
  CONTEXT_LIST_HEADER,
  compareContextSamePool,
  isProtectedContextCandidate,
  selectContextLines,
  type ContextSamePoolComparison,
} from './context-policy-selection.js';
import { type EvidenceAnswerModelIdentityKind, type EvidenceQaQualificationStatus } from './evidence-answer-contract.js';
import { extractRetrievalTerms, RETRIEVAL_QUERY_MAX_CHARS } from './retrieval-terms.js';
import { contextModelCallObserver } from './context-model-call-observer.js';
import { renderContextContent, renderContextLine, renderContextSelection } from './context-selection-renderer.js';
import { ContextEvaluationRunner } from './context-evaluation-preview.js';

export type ContextSamePoolResult =
  | Extract<ContextSamePoolComparison, { state: 'INPUT_UNAVAILABLE' | 'HARD_FAILURE' }>
  | (Extract<ContextSamePoolComparison, { state: 'READY' }> & {
      readonly expiresAtMs: number;
      readonly baselineContent: string;
      readonly candidateContent: string;
      readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
    });

export class Context extends ContextEvaluationRunner implements ContextPort, OwnerWorkParticipant {
  readonly participantName = 'CONTEXT_PACKS';
  readonly participantId = 'context-pack-expiry';
  readonly lane = 'MAINTENANCE' as const;

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverPackExpiryClaims(nowMs);
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository.claimDuePackExpiry(nowMs, limit);
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return claim.ownerId === this.participantId && this.dependencies.repository.renewPackExpiry(claim, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    if (claim.ownerId !== this.participantId || signal.aborted) throw new ContextCommitRejected();
    this.dependencies.repository.completePackExpiry(claim);
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    if (claim.ownerId === this.participantId) this.dependencies.repository.failPackExpiry(claim, failure.errorCode);
  }

  validateFeedbackItems(input: {
    runIds: readonly string[];
    items: readonly { packId: string | null; cognitiveRevisionId: string; judgment: string }[];
  }): boolean {
    return this.dependencies.repository.validateFeedbackItems(input);
  }

  samePoolSourceRefs(packId: string): {
    readonly runId: string;
    readonly expiresAtMs: number;
    readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
  } | null {
    const frame = this.dependencies.repository.readSamePoolFrame(packId, this.dependencies.nowMs());
    return frame === null ? null : { runId: frame.runId, expiresAtMs: frame.expiresAtMs, evidenceSources: frame.evidenceSources };
  }

  evaluationRouteFacts(packId: string): {
    readonly vectorState: ContextCandidateSelection['retrievalTrace']['vectorState'];
    readonly rerankState: ContextCandidateSelection['retrievalTrace']['rerankState'];
  } | null {
    if (this.dependencies.repository.readEvaluationQuery(packId, this.dependencies.nowMs()) === null) return null;
    const frame = this.dependencies.repository.readSamePoolFrame(packId, this.dependencies.nowMs());
    return frame === null ? null : { vectorState: frame.vectorState, rerankState: frame.rerankState };
  }

  packIdForIdentity(packIdentity: string, runId: string): string | null {
    return this.dependencies.repository.packIdForIdentity(packIdentity, runId);
  }

  observedSelectionResources(
    packIdentity: string,
    runId: string,
    optionalBudgetPercent: 75 | 50,
  ): {
    readonly baselineOrdinaryChars: number;
    readonly actualOrdinaryChars: number;
  } | null {
    const packId = this.dependencies.repository.packIdForIdentity(packIdentity, runId);
    const frame = packId === null ? null : this.dependencies.repository.readSamePoolFrame(packId, this.dependencies.nowMs());
    if (frame === null || frame.runId !== runId || frame.evidenceAnswerKind !== 'EVIDENCE_LIST_ONLY') return null;
    const baseline = selectContextLines({
      candidates: frame.candidates,
      maxItems: frame.maxItems,
      maxChars: frame.outputBudgetChars,
      optionalBudgetPercent: 100,
    });
    const actual = selectContextLines({
      candidates: frame.candidates,
      maxItems: frame.maxItems,
      maxChars: frame.outputBudgetChars,
      optionalBudgetPercent,
    });
    if (
      JSON.stringify(actual.selectedRevisionIds) !==
      JSON.stringify(frame.candidates.filter((candidate) => candidate.selected).map((candidate) => candidate.revisionId))
    )
      return null;
    return {
      baselineOrdinaryChars: baseline.selectedOrdinaryChars,
      actualOrdinaryChars: actual.selectedOrdinaryChars,
    };
  }

  compareSamePool(input: {
    readonly packId: string;
    readonly runIds: readonly string[];
    readonly neededRevisionIds: readonly string[];
    readonly irrelevantRevisionIds: readonly string[];
    readonly baselineOptionalBudgetPercent?: 100 | 75 | 50;
    readonly optionalBudgetPercent: 75 | 50;
  }): ContextSamePoolResult {
    const frame = this.dependencies.repository.readSamePoolFrame(input.packId, this.dependencies.nowMs());
    if (frame === null || !input.runIds.includes(frame.runId)) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'PACK_FRAME_UNAVAILABLE' };
    }
    if (
      frame.evidenceAnswerKind !== 'EVIDENCE_LIST_ONLY' ||
      !frame.qaListOnlyByUserChoice ||
      !['PROFILE_UNAVAILABLE', 'PERMISSION_REQUIRED', 'QUALIFICATION_REQUIRED', 'QUALIFICATION_EXPIRED'].includes(frame.evidenceAnswerReasonCode ?? '') ||
      !this.dependencies.evidenceAnswer.listOnlyByUserChoice()
    ) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'QA_REQUIRES_PREVIEW' };
    }
    let current: ReturnType<ContextDependencies['evidencePackager']['package']>;
    try {
      current = this.dependencies.evidencePackager.package(
        frame.candidates.map(({ cognitionId, revisionId }) => ({
          cognitionId,
          revisionId,
        })),
      );
      if (current.length !== frame.candidates.length) return { state: 'INPUT_UNAVAILABLE', reason: 'CANDIDATE_STALE' };
    } catch (error) {
      if (error instanceof ContextIndexStale) return { state: 'INPUT_UNAVAILABLE', reason: 'CANDIDATE_STALE' };
      throw error;
    }
    const compared = compareContextSamePool({
      candidates: frame.candidates,
      maxItems: frame.maxItems,
      maxChars: frame.outputBudgetChars,
      neededRevisionIds: input.neededRevisionIds,
      irrelevantRevisionIds: input.irrelevantRevisionIds,
      ...(input.baselineOptionalBudgetPercent === undefined
        ? {}
        : {
            baselineOptionalBudgetPercent: input.baselineOptionalBudgetPercent,
          }),
      optionalBudgetPercent: input.optionalBudgetPercent,
    });
    if (compared.state !== 'READY') return compared;
    const lines = new Map(current.map(({ revision }) => [revision.revisionId, renderContextLine(revision)]));
    const render = (revisionIds: readonly string[]) =>
      revisionIds.length === 0 ? '' : CONTEXT_LIST_HEADER + revisionIds.map((revisionId) => lines.get(revisionId)).join('');
    const baselineContent = render(compared.baselineRevisionIds);
    if (baselineContent !== frame.renderedContent) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'BASELINE_CONTENT_MISMATCH' };
    }
    return {
      ...compared,
      expiresAtMs: frame.expiresAtMs,
      baselineContent,
      candidateContent: render(compared.candidateRevisionIds),
      evidenceSources: [
        ...new Map(
          current.flatMap(({ evidenceSpans }) =>
            evidenceSpans.map(({ sourceId, sourceRevisionId }) => [JSON.stringify([sourceId, sourceRevisionId]), { sourceId, sourceRevisionId }] as const),
          ),
        ).values(),
      ],
    };
  }

  async prepare(request: ContextRequest): Promise<PreparedContextPack> {
    const profile = this.dependencies.activeLlmProfile?.() ?? null;
    if (profile !== null)
      this.dependencies.repository.beginModelRoutePrepare(request.exposureId, profile.profileId, profile.generation, this.dependencies.nowMs());
    try {
      return await this.prepareRegistered(request);
    } catch (error) {
      this.dependencies.repository.endModelRoutePrepare(request.exposureId);
      throw error;
    }
  }

  releasePrepared(exposureId: string): void {
    this.dependencies.repository.endModelRoutePrepare(exposureId);
  }

  private async prepareRegistered(request: ContextRequest): Promise<PreparedContextPack> {
    this.assertBeforeDeadline(request.deadlineMs);
    const modelSubject = {
      kind: 'EXPOSURE' as const,
      id: request.exposureId,
      expiresAtMs: this.dependencies.nowMs() + this.dependencies.retentionDays() * 86_400_000,
    };
    const query = request.taskText.slice(0, RETRIEVAL_QUERY_MAX_CHARS);
    const terms = extractRetrievalTerms(`${query} ${(request.currentCwd ?? '').slice(0, 512)}`);
    const asOfMs = this.dependencies.nowMs();
    this.assertBeforeDeadline(request.deadlineMs);
    const queryBinding = this.dependencies.repository.bindLiveQuery({
      runId: request.runId,
      nativeTurnId: request.nativeTurnId,
      taskText: request.taskText,
      currentCwd: request.currentCwd,
    });
    const selection = await this.dependencies.selector.select({
      userId: request.userId,
      agentRegistrationId: request.agentRegistrationId,
      contextPermissionGeneration: request.contextPermissionGeneration,
      queryText: query,
      terms,
      evaluatedAtMs: asOfMs,
      limit: Math.max(request.maxItems * 4, 20),
      deadlineMs: request.deadlineMs,
      signal: request.signal,
      weightMode: request.weightMode ?? 'EQUAL',
      route: request.route ?? 'CURRENT',
      embeddingAttempt: contextModelCallObserver(this.dependencies.repository, modelSubject, 'QUERY_EMBEDDING'),
      rerankAttempt: contextModelCallObserver(this.dependencies.repository, modelSubject, 'RERANK'),
    });
    const candidateRefs = selection.candidateRefs;
    const ownerWatermark = selection.cognitionWatermark;
    this.assertBeforeDeadline(request.deadlineMs);
    const packaged = this.dependencies.evidencePackager.package(candidateRefs);
    this.assertBeforeDeadline(request.deadlineMs);
    const { items, decisions, candidates, includedCandidates, evidenceList, truncated } = renderContextSelection({
      packaged,
      hasTaskTerms: terms.length > 0,
      asOfMs,
      maxItems: request.maxItems,
      maxChars: request.outputBudgetChars,
      optionalBudgetPercent: request.optionalBudgetPercent ?? 100,
      checkDeadline: () => this.assertBeforeDeadline(request.deadlineMs),
    });
    if (query.length < request.taskText.length) {
      decisions.push({ cognitionId: null, revisionId: null, outcome: 'EXCLUDED', reasonCodes: ['QUERY_TRUNCATED'] });
    }
    this.assertBeforeDeadline(request.deadlineMs);
    const {
      taskText: _taskText,
      currentCwd: _currentCwd,
      deadlineMs: _deadlineMs,
      signal: _signal,
      policyPayloadDigest: _policyPayloadDigest,
      ...identity
    } = request;
    const base: PreparedContextPack = {
      packId: randomUUID(),
      packIdentity: randomUUID(),
      requestIdentity: contextRequestIdentity(identity, ownerWatermark),
      runId: request.runId,
      request: identity,
      evaluatedAtMs: asOfMs,
      deadlineMs: request.deadlineMs,
      cognitionWatermark: ownerWatermark,
      contextWatermark: selection.contextWatermark,
      retrievalTrace: selection.retrievalTrace,
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' },
      rendererVersion: CONTEXT_RENDERER_VERSION,
      items,
      decisions,
      renderedContent: evidenceList,
      truncated,
    };
    const evidenceAnswer = await this.dependencies.evidenceAnswer.answer({
      question: query,
      retrievalTrace: selection.retrievalTrace,
      candidates: includedCandidates,
      deadlineMs: request.deadlineMs,
      signal: request.signal,
      attempt: contextModelCallObserver(this.dependencies.repository, modelSubject, 'EVIDENCE_QA'),
      ...(request.policyPayloadDigest === undefined ? {} : { policyPayloadDigest: request.policyPayloadDigest }),
      recheck: async () =>
        this.dependencies.repository.transact(
          () => this.evidenceStillCurrent(base.items) && this.dependencies.repository.finalRecheck(base, this.dependencies.nowMs()) === 'OK',
        ),
    });
    this.assertBeforeDeadline(request.deadlineMs);
    const protectedList = includedCandidates
      .filter(({ revision }) => isProtectedContextCandidate(revision))
      .map(({ revision }) => renderContextLine(revision))
      .join('');
    const rendered = renderContextContent(
      evidenceAnswer,
      evidenceList,
      protectedList.length === 0 ? '' : `Sapilume cognition:\n${protectedList}`,
      request.outputBudgetChars,
    );
    return {
      ...base,
      evidenceAnswer: rendered.answer,
      renderedContent: rendered.content,
      truncated: truncated || rendered.truncated,
      selectionFrame: {
        candidates: candidateRefs.flatMap((ref, rank) => {
          if (!candidates.some(({ revision }) => revision.revisionId === ref.revisionId)) return [];
          const candidate = packaged.find(({ revision }) => revision.revisionId === ref.revisionId)?.revision;
          const decision = decisions.find((entry) => entry.revisionId === ref.revisionId);
          const selected = items.some((item) => item.revisionId === ref.revisionId);
          const protectedCandidate = rank < selection.protectedCount;
          const ranks = selection.candidateRanks?.find((entry) => entry.revisionId === ref.revisionId);
          return [
            {
              cognitionId: ref.cognitionId,
              revisionId: ref.revisionId,
              rank,
              lexicalRank: ranks?.lexical ?? null,
              vectorRank: ranks?.vector ?? null,
              relationRank: ranks?.relation ?? null,
              continuousRank: ranks?.continuous ?? null,
              lineChars: candidate === undefined ? 0 : renderContextLine(candidate).length,
              protected: protectedCandidate,
              selected,
              renderedLine: selected && (!rendered.protectedOnly || protectedCandidate),
              usedForQa: selected,
              reasonCodes: decision?.reasonCodes ?? [],
            },
          ];
        }),
        queryBinding,
        maxItems: request.maxItems,
        outputBudgetChars: request.outputBudgetChars,
        evaluatedAtMs: asOfMs,
        cognitionWatermark: ownerWatermark,
        contextWatermark: selection.contextWatermark,
        rendererVersion: CONTEXT_RENDERER_VERSION,
        qaListOnlyByUserChoice: this.dependencies.evidenceAnswer.listOnlyByUserChoice(),
      },
    };
  }

  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T, policyPayloadDigest?: string): T {
    try {
      this.assertBeforeDeadline(prepared.deadlineMs);
      return this.dependencies.repository.transact(() => {
        if (!this.evidenceStillCurrent(prepared.items)) throw new ContextIndexStale();
        const current = this.dependencies.evidenceAnswer.isCurrent(prepared.evidenceAnswer, policyPayloadDigest) ? prepared : downgradeStaleAnswer(prepared);
        const recheck = this.dependencies.repository.finalRecheck(current, this.dependencies.nowMs());
        if (recheck === 'INDEX_STALE') throw new ContextIndexStale();
        if (recheck === 'REJECTED') throw new ContextCommitRejected();
        this.dependencies.repository.persist(current, this.dependencies.retentionDays());
        this.assertBeforeDeadline(current.deadlineMs);
        const result = committer(current);
        this.assertBeforeDeadline(current.deadlineMs);
        return result;
      });
    } finally {
      this.releasePrepared(prepared.request.exposureId);
    }
  }

  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null {
    return this.dependencies.repository.readFrozen(input);
  }

  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null {
    return this.dependencies.repository.explanationSummary(input);
  }

  suggestionEvidenceIssue(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextSuggestionEvidenceIssue | null {
    return this.dependencies.repository.suggestionEvidenceIssue(input);
  }

  explain(input: { packId: string; cognitionId?: string | undefined }): ContextPackExplanation | null {
    const frozen = this.dependencies.repository.readExplanation(input.packId);
    if (frozen === null || input.cognitionId === undefined) return frozen;
    const decided = frozen.decisions.find((decision) => decision.cognitionId === input.cognitionId);
    if (decided !== undefined) {
      return { ...frozen, status: 'FROZEN', selectedDecision: decided };
    }
    // Absence is itself frozen truth: this Cognition was not evaluated for
    // this Pack. Current Cognition state must never be used to invent a past
    // scope, lifecycle, deletion or relevance decision.
    return { ...frozen, status: 'HISTORICAL_DECISION_UNAVAILABLE', selectedDecision: null };
  }

  latestPackForCognition(cognitionId: string): string | null {
    return this.dependencies.repository.findLatestPackForCognition(cognitionId);
  }

  countPacksForRun(runId: string): number {
    return this.dependencies.repository.countPacksForRun(runId);
  }

  applyAgentRunDeletion(operation: AgentRunDeletionOperation): boolean {
    return this.dependencies.repository.deletePacksForRunBatch(operation.runId, 3).complete;
  }

  async qualifyEvidenceAnswer(input: {
    readonly modelIdentityKind: EvidenceAnswerModelIdentityKind;
    readonly signal: AbortSignal;
    readonly policyPayloadDigest?: string;
  }): Promise<EvidenceQaQualificationStatus> {
    await this.dependencies.evidenceAnswer.qualify(input);
    return this.dependencies.evidenceAnswer.status();
  }

  evidenceAnswerQualificationStatus(): EvidenceQaQualificationStatus {
    return this.dependencies.evidenceAnswer.status();
  }

  close(): Promise<void> {
    return this.dependencies.selector.close();
  }

  /** Startup/maintenance entry: never runs from prepare, so a failed Context
   * build cannot leave Context owner writes behind before final recheck. */
  purgeExpired(nowMs = Date.now()): number {
    return this.dependencies.repository.purgeExpired(nowMs);
  }

  applySourceDeletion(operation: { readonly sourceId: string }): boolean {
    this.dependencies.repository.invalidateSource(operation.sourceId, Date.now());
    return true;
  }
}

export class ContextCommitRejected extends Error {
  readonly code = 'CONTEXT_COMMIT_REJECTED';
  constructor() {
    super('The Context selection is no longer eligible to commit');
    this.name = 'ContextCommitRejected';
  }
}

export class ContextStateCorrupt extends Error {
  readonly code = 'CONTEXT_STATE_CORRUPT';
  constructor() {
    super('The Context owner state is missing or invalid');
    this.name = 'ContextStateCorrupt';
  }
}

function downgradeStaleAnswer(prepared: PreparedContextPack): PreparedContextPack {
  const evidenceList =
    prepared.items.length === 0
      ? ''
      : `Sapilume cognition:\n${prepared.items.map((item) => `- [${item.type}; ${item.applicabilitySummary}] ${item.statement}\n`).join('')}`;
  return {
    ...prepared,
    evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' },
    renderedContent: evidenceList,
    truncated: prepared.decisions.some(
      (decision) => decision.reasonCodes.includes('EXCLUDED_TRUNCATED_BY_BUDGET') || decision.reasonCodes.includes('EXCLUDED_PROTECTED_BUDGET'),
    ),
    ...(prepared.selectionFrame === undefined
      ? {}
      : {
          selectionFrame: {
            ...prepared.selectionFrame,
            candidates: prepared.selectionFrame.candidates.map((candidate) => ({
              ...candidate,
              renderedLine: candidate.selected,
            })),
          },
        }),
  };
}

function contextRequestIdentity(request: Omit<ContextRequest, 'taskText' | 'currentCwd' | 'deadlineMs' | 'signal'>, cognitionWatermark: string): string {
  return [
    request.runId,
    request.exposureId,
    request.nativeTurnId,
    request.contextPermissionGeneration,
    request.deletionGenerationObserved,
    request.maxItems,
    request.outputBudgetChars,
    cognitionWatermark,
    CONTEXT_RENDERER_VERSION,
  ].join(':');
}
