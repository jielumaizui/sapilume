import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { AgentRunDeletionOperation } from '../data-lifecycle/data-lifecycle.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type {
  ContextDependencies,
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackItem,
  ContextPackSnapshot,
  ContextPort,
  ContextReasonCode,
  ContextRequest,
  ContextSuggestionEvidenceIssue,
  PreparedContextPack,
} from './context-contract.js';
import { CONTEXT_RENDERER_VERSION, ContextDeadlineExceeded, ContextIndexStale } from './context-contract.js';
import { sameContextEvidenceSpans } from './context-evidence-packager.js';
import {
  CONTEXT_LIST_HEADER,
  compareContextSamePool,
  isProtectedContextCandidate,
  selectContextLines,
  type ContextSamePoolComparison,
} from './context-policy-selection.js';
import type { EvidenceAnswer, EvidenceAnswerModelIdentityKind, EvidenceQaQualificationStatus } from './evidence-answer-contract.js';
import { extractRetrievalTerms, RETRIEVAL_QUERY_MAX_CHARS } from './retrieval-terms.js';

export type ContextSamePoolResult =
  | Extract<ContextSamePoolComparison, { state: 'INPUT_UNAVAILABLE' | 'HARD_FAILURE' }>
  | (Extract<ContextSamePoolComparison, { state: 'READY' }> & {
      readonly expiresAtMs: number;
      readonly baselineContent: string;
      readonly candidateContent: string;
      readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
    });

export class Context implements ContextPort, OwnerWorkParticipant {
  readonly participantName = 'CONTEXT_PACKS';
  readonly participantId = 'context-pack-expiry';
  readonly lane = 'MAINTENANCE' as const;

  constructor(private readonly dependencies: ContextDependencies) {}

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

  listOnlyByUserChoice(): boolean {
    return this.dependencies.evidenceAnswer.listOnlyByUserChoice();
  }

  samePoolSourceRefs(packId: string): {
    readonly runId: string;
    readonly expiresAtMs: number;
    readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
  } | null {
    const frame = this.dependencies.repository.readSamePoolFrame(packId, this.dependencies.nowMs());
    return frame === null ? null : { runId: frame.runId, expiresAtMs: frame.expiresAtMs, evidenceSources: frame.evidenceSources };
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
    const lines = new Map(current.map(({ revision }) => [revision.revisionId, renderLine(revision)]));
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
    this.assertBeforeDeadline(request.deadlineMs);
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
    });
    const candidateRefs = selection.candidateRefs;
    const ownerWatermark = selection.cognitionWatermark;
    this.assertBeforeDeadline(request.deadlineMs);
    const packaged = this.dependencies.evidencePackager.package(candidateRefs);
    this.assertBeforeDeadline(request.deadlineMs);
    const items: ContextPackItem[] = [];
    const decisions: Array<{
      cognitionId: string | null;
      revisionId: string | null;
      outcome: 'INCLUDED' | 'EXCLUDED';
      reasonCodes: readonly ContextReasonCode[];
    }> = [];
    const candidates: Array<(typeof packaged)[number]> = [];
    for (const packagedCandidate of packaged) {
      this.assertBeforeDeadline(request.deadlineMs);
      const candidate = packagedCandidate.revision;
      const exclusion = exclusionReason(candidate, terms.length > 0, asOfMs);
      if (exclusion === null) {
        candidates.push(packagedCandidate);
        continue;
      }
      decisions.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        outcome: 'EXCLUDED',
        reasonCodes: [exclusion],
      });
    }
    this.assertBeforeDeadline(request.deadlineMs);
    const lineSelection = selectContextLines({
      candidates: candidates.map(({ revision }) => ({
        revisionId: revision.revisionId,
        lineChars: renderLine(revision).length,
        protected: isProtectedContextCandidate(revision),
      })),
      maxItems: request.maxItems,
      maxChars: request.outputBudgetChars,
      optionalBudgetPercent: request.optionalBudgetPercent ?? 100,
    });
    const selectedIds = new Set(lineSelection.selectedRevisionIds);
    const orderedCandidates = [
      ...candidates.filter(({ revision }) => isProtectedContextCandidate(revision)),
      ...candidates.filter(({ revision }) => !isProtectedContextCandidate(revision)),
    ];
    let evidenceList = CONTEXT_LIST_HEADER;
    const truncated = lineSelection.excludedProtectedRevisionIds.length + lineSelection.excludedOrdinaryRevisionIds.length > 0;
    const includedCandidates: Array<(typeof packaged)[number]> = [];
    for (const packagedCandidate of orderedCandidates) {
      this.assertBeforeDeadline(request.deadlineMs);
      const candidate = packagedCandidate.revision;
      const inclusionCodes: ContextReasonCode[] = [
        'INCLUDED_APPLICABILITY_MATCH',
        'INCLUDED_TEMPORAL_MATCH',
        ...(terms.length > 0 ? (['INCLUDED_TASK_RELEVANT'] as const) : []),
        ...(candidate.type === 'UserDirective' ? (['INCLUDED_USER_DIRECTIVE_PRIORITY'] as const) : []),
      ];
      const line = renderLine(candidate);
      if (!selectedIds.has(candidate.revisionId)) {
        decisions.push({
          cognitionId: candidate.cognitionId,
          revisionId: candidate.revisionId,
          outcome: 'EXCLUDED',
          reasonCodes: [isProtectedContextCandidate(candidate) ? 'EXCLUDED_PROTECTED_BUDGET' : 'EXCLUDED_TRUNCATED_BY_BUDGET'],
        });
        continue;
      }
      items.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        type: candidate.type,
        applicabilitySummary: candidate.applicability.summary,
        statement: candidate.statement,
        allowedInfluence: candidate.allowedInfluence,
        temporalSummary: JSON.stringify(candidate.temporalValidity),
        uncertainty: candidate.uncertainty,
        conflictNotice: candidate.conflictNotice,
        provenanceHealth: candidate.provenanceHealth,
        evidenceState: 'PACKAGED',
        evidenceSpans: packagedCandidate.evidenceSpans,
        inclusionCodes,
      });
      includedCandidates.push(packagedCandidate);
      decisions.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        outcome: 'INCLUDED',
        reasonCodes: inclusionCodes,
      });
      evidenceList += line;
    }
    if (query.length < request.taskText.length) {
      decisions.push({ cognitionId: null, revisionId: null, outcome: 'EXCLUDED', reasonCodes: ['QUERY_TRUNCATED'] });
    }
    if (items.length === 0) {
      evidenceList = '';
    }
    this.assertBeforeDeadline(request.deadlineMs);
    const { taskText: _taskText, currentCwd: _currentCwd, deadlineMs: _deadlineMs, signal: _signal, ...identity } = request;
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
      recheck: async () =>
        this.dependencies.repository.transact(
          () => this.evidenceStillCurrent(base.items) && this.dependencies.repository.finalRecheck(base, this.dependencies.nowMs()) === 'OK',
        ),
    });
    this.assertBeforeDeadline(request.deadlineMs);
    const protectedList = includedCandidates
      .filter(({ revision }) => isProtectedContextCandidate(revision))
      .map(({ revision }) => renderLine(revision))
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
              lineChars: candidate === undefined ? 0 : renderLine(candidate).length,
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

  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T): T {
    this.assertBeforeDeadline(prepared.deadlineMs);
    return this.dependencies.repository.transact(() => {
      if (!this.evidenceStillCurrent(prepared.items)) throw new ContextIndexStale();
      const current = this.dependencies.evidenceAnswer.isCurrent(prepared.evidenceAnswer) ? prepared : downgradeStaleAnswer(prepared);
      const recheck = this.dependencies.repository.finalRecheck(current, this.dependencies.nowMs());
      if (recheck === 'INDEX_STALE') throw new ContextIndexStale();
      if (recheck === 'REJECTED') throw new ContextCommitRejected();
      this.dependencies.repository.persist(current, this.dependencies.retentionDays());
      this.assertBeforeDeadline(current.deadlineMs);
      const result = committer(current);
      this.assertBeforeDeadline(current.deadlineMs);
      return result;
    });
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

  private assertBeforeDeadline(deadlineMs: number): void {
    if (this.dependencies.deadlineNowMs() >= deadlineMs) {
      throw new ContextDeadlineExceeded();
    }
  }

  private evidenceStillCurrent(items: PreparedContextPack['items']): boolean {
    const currentEvidence = this.dependencies.evidencePackager.package(items.map(({ revisionId, cognitionId }) => ({ revisionId, cognitionId })));
    return (
      currentEvidence.length === items.length &&
      currentEvidence.every((candidate, index) => sameContextEvidenceSpans(candidate.evidenceSpans, items[index]?.evidenceSpans ?? []))
    );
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

type ContextEligibilityCandidate = Pick<CurrentCognitionRevision, 'allowedInfluence' | 'type' | 'temporalValidity'>;

function isContinuousContextType(type: string): boolean {
  return type === 'UserDirective' || type === 'UserPreference' || type === 'UserDecision';
}

function exclusionReason(candidate: ContextEligibilityCandidate, hasTaskTerms: boolean, asOfMs: number): ContextReasonCode | null {
  const temporal = candidate.temporalValidity;
  if ((temporal.kind === 'EFFECTIVE_FROM' || temporal.kind === 'EFFECTIVE_DURING') && asOfMs < temporal.effectiveFromMs) {
    return 'EXCLUDED_NOT_YET_EFFECTIVE';
  }
  if ((temporal.kind === 'EXPIRES_AT' || temporal.kind === 'EFFECTIVE_DURING') && asOfMs >= temporal.expiresAtMs) {
    return 'EXCLUDED_TEMPORALLY_EXPIRED';
  }
  if (!candidate.allowedInfluence.includes('RETRIEVAL')) {
    return 'EXCLUDED_INFLUENCE_NOT_APPLICABLE';
  }
  if (!hasTaskTerms && !isContinuousContextType(candidate.type)) {
    return 'EXCLUDED_LOW_RELEVANCE';
  }
  return null;
}

function renderLine(candidate: CurrentCognitionRevision): string {
  return `- [${candidate.type}; ${candidate.applicability.summary}] ${candidate.statement}\n`;
}

function renderContextContent(
  answer: EvidenceAnswer,
  evidenceList: string,
  protectedList: string,
  budget: number,
): { readonly answer: EvidenceAnswer; readonly content: string; readonly truncated: boolean; readonly protectedOnly: boolean } {
  if (answer.kind === 'EVIDENCE_LIST_ONLY') return { answer, content: evidenceList, truncated: false, protectedOnly: false };
  const answerContent =
    answer.kind === 'ABSTAIN'
      ? 'Sapilume evidence answer: insufficient evidence.\n'
      : `Sapilume evidence answer:\n${answer.claims
          .map((claim) => `- ${claim.text} [${claim.evidenceSpanIds.map((id) => `evidence:${id}`).join(', ')}]\n`)
          .join('')}`;
  if (answerContent.length + evidenceList.length <= budget) {
    return { answer, content: answerContent + evidenceList, truncated: false, protectedOnly: false };
  }
  if (protectedList.length > 0 && answerContent.length + protectedList.length <= budget) {
    return { answer, content: answerContent + protectedList, truncated: true, protectedOnly: true };
  }
  return {
    answer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OUTPUT_BUDGET' },
    content: evidenceList,
    truncated: true,
    protectedOnly: false,
  };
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
