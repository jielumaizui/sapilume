import { taskRequiresSynthesis } from './retrieval-shortcut.js';
import { buildTaskQuery } from './task-query.js';
import type { ModelAttemptObserver } from '../cognition/cognition-model-port.js';
import type {
  ContextCandidateSelection,
  ContextDependencies,
  ContextEvaluationInputRef,
  ContextPackItem,
  ContextSelectionPolicy,
  PreRerankCandidateSelection,
} from './context-contract.js';
import { ContextDeadlineExceeded } from './context-contract.js';
import { sameContextEvidenceSpans } from './context-evidence-packager.js';
import { CONTEXT_LIST_HEADER, isProtectedContextCandidate } from './context-policy-selection.js';
import {
  evidenceAnswerRetrievalMode,
  type EvidenceAnswerModelIdentityKind,
  type EvidenceAnswer,
  type EvidenceAnswerRetrievalMode,
  type EvaluationQaQualificationPlan,
  type EvaluationQaProfileRef,
} from './evidence-answer-contract.js';
import { extractRetrievalTerms } from './retrieval-terms.js';
import { contextExclusionReason, renderContextContent, renderContextLine, renderContextSelection } from './context-selection-renderer.js';

export type ContextEvaluationCut =
  | { readonly state: 'INPUT_UNAVAILABLE'; readonly reason: string }
  | {
      readonly state: 'READY';
      readonly sourceId: string;
      readonly sourceRevisionId: string;
      readonly expiresAtMs: number;
      readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
      readonly arms: readonly [PreRerankCandidateSelection, PreRerankCandidateSelection];
    };

export type ContextEvaluationRerank =
  | { readonly state: 'INPUT_UNAVAILABLE'; readonly reason: string }
  | { readonly state: 'READY'; readonly selection: Awaited<ReturnType<ContextDependencies['selector']['rerankEvaluationArm']>> };

export type ContextEvaluationPreview =
  | { readonly state: 'INPUT_UNAVAILABLE' | 'HARD_FAILURE'; readonly reason: string }
  | {
      readonly state: 'READY';
      readonly content: string;
      readonly answerKind: EvidenceAnswer['kind'];
      readonly revisionIds: readonly string[];
      readonly ordinaryChars: number;
      readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
    };

export class ContextEvaluationRunner {
  constructor(protected readonly dependencies: ContextDependencies) {}

  listEvaluationQaFrames(limit: number) {
    return this.dependencies.repository.listEvaluationQaFrames(this.dependencies.nowMs(), limit);
  }

  listOnlyByUserChoice(sourceIds?: readonly string[]): boolean {
    return this.dependencies.evidenceAnswer.listOnlyByUserChoice(sourceIds);
  }

  evaluationInputRef(inputRef: ContextEvaluationInputRef): {
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly agentRegistrationId: string;
  } | null {
    const query = this.readEvaluationInput(inputRef);
    return query === null ? null : { sourceId: query.sourceId, sourceRevisionId: query.sourceRevisionId, agentRegistrationId: query.agentRegistrationId };
  }

  private readEvaluationInput(inputRef: ContextEvaluationInputRef) {
    const nowMs = this.dependencies.nowMs();
    return inputRef.kind === 'EXACT_SOURCE'
      ? this.dependencies.repository.readEvaluationQuery(inputRef.packId, nowMs)
      : this.dependencies.repository.readControlledEvaluationQuery(inputRef, nowMs);
  }

  async prepareEvaluationCut(input: {
    readonly inputRef: ContextEvaluationInputRef;
    readonly baseline: ContextSelectionPolicy;
    readonly candidate: ContextSelectionPolicy;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly embeddingAttempt: ModelAttemptObserver;
  }): Promise<ContextEvaluationCut> {
    this.assertBeforeDeadline(input.deadlineMs);
    const query = this.readEvaluationInput(input.inputRef);
    if (query === null) return { state: 'INPUT_UNAVAILABLE', reason: 'EXACT_SOURCE_UNAVAILABLE' };
    const queryText = buildTaskQuery(query.taskText).text;
    const terms = extractRetrievalTerms(`${queryText} ${query.cwd.slice(0, 512)}`);
    const selections = await this.dependencies.selector.selectPair({
      userId: query.userId,
      agentRegistrationId: query.agentRegistrationId,
      contextPermissionGeneration: query.contextPermissionGeneration,
      queryText,
      sourceIds: [query.sourceId],
      ...(query.taskQuery === undefined ? {} : { taskQuery: query.taskQuery }),
      terms,
      limit: Math.max(query.maxItems * 4, 20),
      deadlineMs: input.deadlineMs,
      signal: input.signal,
      purpose: 'EVOLUTION_EVALUATION',
      embeddingAttempt: input.embeddingAttempt,
      arms: [input.baseline, input.candidate],
    });
    this.assertBeforeDeadline(input.deadlineMs);
    const requiredVector = [input.baseline, input.candidate].some(
      (policy, index) => policy.weightMode !== 'EQUAL' && policy.route !== 'LEXICAL_ONLY' && selections[index]!.retrievalTrace.vectorState !== 'USED',
    );
    if (requiredVector) return { state: 'INPUT_UNAVAILABLE', reason: 'VECTOR_ROUTE_UNAVAILABLE' };
    const refs = [...new Map(selections.flatMap((selection) => selection.candidateRefs).map((ref) => [ref.revisionId, ref])).values()];
    if (refs.length > 160) return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_OVER_LIMIT' };
    const packaged = this.dependencies.evidencePackager.package(refs);
    if (packaged.length !== refs.length) return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    const byRevision = new Map(packaged.map((candidate) => [candidate.revision.revisionId, candidate]));
    const valid = (revisionId: string) => {
      const packagedCandidate = byRevision.get(revisionId);
      return (
        packagedCandidate !== undefined &&
        contextExclusionReason(packagedCandidate.revision, terms.length > 0, selections[0].retrievalTrace.evaluatedAtMs) === null
      );
    };
    const arm = (selection: (typeof selections)[number]): PreRerankCandidateSelection => {
      const protectedIds = new Set(selection.candidateRefs.slice(0, selection.protectedCount).map((ref) => ref.revisionId));
      const candidateRefs = selection.candidateRefs.filter((ref) => valid(ref.revisionId));
      const ids = new Set(candidateRefs.map((ref) => ref.revisionId));
      return {
        ...selection,
        candidateRefs,
        protectedCount: candidateRefs.filter((ref) => protectedIds.has(ref.revisionId)).length,
        ...(selection.candidateRanks === undefined ? {} : { candidateRanks: selection.candidateRanks.filter((rank) => ids.has(rank.revisionId)) }),
      };
    };
    const stillCurrent = this.dependencies.repository.transact(() => {
      const finalQuery = this.readEvaluationInput(input.inputRef);
      return (
        finalQuery !== null &&
        finalQuery.sourceRevisionId === query.sourceRevisionId &&
        finalQuery.taskText === query.taskText &&
        finalQuery.cwd === query.cwd &&
        this.evidenceStillCurrent(
          packaged.map(({ revision, evidenceSpans }) => ({
            cognitionId: revision.cognitionId,
            revisionId: revision.revisionId,
            evidenceSpans,
          })),
        )
      );
    });
    if (!stillCurrent) return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    return {
      state: 'READY',
      sourceId: query.sourceId,
      sourceRevisionId: query.sourceRevisionId,
      expiresAtMs: query.expiresAtMs,
      evidenceSources: [
        ...new Map(
          packaged.flatMap(({ evidenceSpans }) =>
            evidenceSpans.map(({ sourceId, sourceRevisionId }) => [JSON.stringify([sourceId, sourceRevisionId]), { sourceId, sourceRevisionId }] as const),
          ),
        ).values(),
      ],
      arms: [arm(selections[0]), arm(selections[1])],
    };
  }

  async rerankEvaluationArm(input: {
    readonly inputRef: ContextEvaluationInputRef;
    readonly selection: PreRerankCandidateSelection;
    readonly route: ContextSelectionPolicy['route'];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly attempt: ModelAttemptObserver;
  }): Promise<ContextEvaluationRerank> {
    this.assertBeforeDeadline(input.deadlineMs);
    const query = this.readEvaluationInput(input.inputRef);
    if (query === null) return { state: 'INPUT_UNAVAILABLE', reason: 'EXACT_SOURCE_UNAVAILABLE' };
    const packaged = this.dependencies.evidencePackager.package(input.selection.candidateRefs);
    const exactItems = packaged.map(({ revision, evidenceSpans }) => ({ cognitionId: revision.cognitionId, revisionId: revision.revisionId, evidenceSpans }));
    if (packaged.length !== input.selection.candidateRefs.length || !this.evidenceStillCurrent(exactItems)) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    }
    const selection = await this.dependencies.selector.rerankEvaluationArm({
      userId: query.userId,
      agentRegistrationId: query.agentRegistrationId,
      contextPermissionGeneration: query.contextPermissionGeneration,
      queryText: buildTaskQuery(query.taskText).text,
      sourceIds: [query.sourceId],
      selection: input.selection,
      route: input.route,
      deadlineMs: input.deadlineMs,
      signal: input.signal,
      attempt: input.attempt,
    });
    this.assertBeforeDeadline(input.deadlineMs);
    const stillCurrent = this.dependencies.repository.transact(() => {
      const current = this.readEvaluationInput(input.inputRef);
      return (
        current !== null &&
        current.sourceRevisionId === query.sourceRevisionId &&
        current.taskText === query.taskText &&
        current.cwd === query.cwd &&
        this.evidenceStillCurrent(exactItems)
      );
    });
    if (!stillCurrent) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    }
    return { state: 'READY', selection };
  }

  evaluationQaPlan(input: {
    readonly inputRef: ContextEvaluationInputRef;
    readonly selection: ContextCandidateSelection;
    readonly policyPayloadDigest: string;
    readonly profileRef?: EvaluationQaProfileRef | undefined;
    readonly modelIdentityKind?: EvidenceAnswerModelIdentityKind | undefined;
  }): EvaluationQaQualificationPlan | { readonly state: 'NOT_REQUIRED' | 'INPUT_UNAVAILABLE' } {
    if (input.inputRef.kind === 'CONTROLLED_NEW') {
      const query = this.readEvaluationInput(input.inputRef);
      if (query === null) return { state: 'INPUT_UNAVAILABLE' };
      return !taskRequiresSynthesis((query.taskQuery ?? buildTaskQuery(query.taskText)).text) || this.listOnlyByUserChoice([query.sourceId])
        ? { state: 'NOT_REQUIRED' }
        : this.dependencies.evidenceAnswer.evaluationQualificationPlan({
            mode: evidenceAnswerRetrievalMode(input.selection.retrievalTrace),
            policyPayloadDigest: input.policyPayloadDigest,
            ...(input.profileRef === undefined ? {} : { profileRef: input.profileRef }),
            ...(input.modelIdentityKind === undefined ? {} : { modelIdentityKind: input.modelIdentityKind }),
          });
    }
    const frame = this.dependencies.repository.readSamePoolFrame(input.inputRef.packId, this.dependencies.nowMs());
    if (frame === null) return { state: 'INPUT_UNAVAILABLE' };
    if (frame.evidenceAnswerKind === 'EVIDENCE_LIST_ONLY')
      return this.evaluationListOnly(input.inputRef, frame) ? { state: 'NOT_REQUIRED' } : { state: 'INPUT_UNAVAILABLE' };
    if (frame.evidenceAnswerKind !== 'ANSWER' && frame.evidenceAnswerKind !== 'ABSTAIN') return { state: 'INPUT_UNAVAILABLE' };
    return this.dependencies.evidenceAnswer.evaluationQualificationPlan({
      mode: evidenceAnswerRetrievalMode(input.selection.retrievalTrace),
      policyPayloadDigest: input.policyPayloadDigest,
      ...(input.profileRef === undefined ? {} : { profileRef: input.profileRef }),
      ...(input.modelIdentityKind === undefined ? {} : { modelIdentityKind: input.modelIdentityKind }),
    });
  }

  private evaluationListOnly(
    inputRef: ContextEvaluationInputRef,
    frame: NonNullable<ReturnType<ContextDependencies['repository']['readSamePoolFrame']>> | null,
  ): boolean {
    const query = this.readEvaluationInput(inputRef);
    if (query === null) return false;
    const taskLocal = !taskRequiresSynthesis((query.taskQuery ?? buildTaskQuery(query.taskText)).text);
    return inputRef.kind === 'CONTROLLED_NEW'
      ? taskLocal || this.listOnlyByUserChoice([query.sourceId])
      : frame?.evidenceAnswerKind === 'EVIDENCE_LIST_ONLY' &&
          ((frame.evidenceAnswerReasonCode === 'SYNTHESIS_NOT_REQUESTED' && taskLocal) ||
            (frame.qaListOnlyByUserChoice && this.listOnlyByUserChoice([query.sourceId])));
  }

  evaluationQaPlanForMode(mode: EvidenceAnswerRetrievalMode, policyPayloadDigest: string, profileRef?: EvaluationQaProfileRef): EvaluationQaQualificationPlan {
    return this.dependencies.evidenceAnswer.evaluationQualificationPlan({
      mode,
      policyPayloadDigest,
      ...(profileRef === undefined ? {} : { profileRef }),
    });
  }

  runEvaluationQualificationCase(input: Parameters<ContextDependencies['evidenceAnswer']['runEvaluationQualificationCase']>[0]): Promise<string | null> {
    return this.dependencies.evidenceAnswer.runEvaluationQualificationCase(input);
  }

  saveEvaluationQualification(input: Parameters<ContextDependencies['evidenceAnswer']['saveEvaluationQualification']>[0]): void {
    this.dependencies.evidenceAnswer.saveEvaluationQualification(input);
  }

  async previewEvaluationArm(input: {
    readonly inputRef: ContextEvaluationInputRef;
    readonly selection: Awaited<ReturnType<ContextDependencies['selector']['rerankEvaluationArm']>>;
    readonly policy: ContextSelectionPolicy;
    readonly policyPayloadDigest: string;
    readonly requiredRevisionIds: readonly string[];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly attempt: ModelAttemptObserver;
    readonly profileRef?: EvaluationQaProfileRef | undefined;
  }): Promise<ContextEvaluationPreview> {
    this.assertBeforeDeadline(input.deadlineMs);
    const query = this.readEvaluationInput(input.inputRef);
    const frame =
      input.inputRef.kind === 'EXACT_SOURCE' ? this.dependencies.repository.readSamePoolFrame(input.inputRef.packId, this.dependencies.nowMs()) : null;
    if (query === null || (input.inputRef.kind === 'EXACT_SOURCE' && frame === null)) return { state: 'INPUT_UNAVAILABLE', reason: 'EXACT_SOURCE_UNAVAILABLE' };
    const listOnly = this.evaluationListOnly(input.inputRef, frame);
    const qa = input.inputRef.kind === 'CONTROLLED_NEW' ? !listOnly : frame?.evidenceAnswerKind === 'ANSWER' || frame?.evidenceAnswerKind === 'ABSTAIN';
    if (!listOnly && !qa) {
      return { state: 'INPUT_UNAVAILABLE', reason: 'QA_REQUIRES_PREVIEW' };
    }
    const packaged = this.dependencies.evidencePackager.package(input.selection.candidateRefs);
    const exactItems = packaged.map(({ revision, evidenceSpans }) => ({
      cognitionId: revision.cognitionId,
      revisionId: revision.revisionId,
      evidenceSpans,
    }));
    if (packaged.length !== input.selection.candidateRefs.length || !this.evidenceStillCurrent(exactItems))
      return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    const rendered = renderContextSelection({
      packaged,
      hasTaskTerms: extractRetrievalTerms(`${buildTaskQuery(query.taskText).text} ${query.cwd.slice(0, 512)}`).length > 0,
      asOfMs: input.selection.retrievalTrace.evaluatedAtMs,
      maxItems: query.maxItems,
      maxChars: query.outputBudgetChars,
      optionalBudgetPercent: input.policy.optionalBudgetPercent,
      checkDeadline: () => this.assertBeforeDeadline(input.deadlineMs),
    });
    const selectedIds = new Set(rendered.items.map((item) => item.revisionId));
    if (input.requiredRevisionIds.some((revisionId) => !selectedIds.has(revisionId))) return { state: 'HARD_FAILURE', reason: 'NEEDED_CONTEXT_MISSING' };
    const stillCurrent = () =>
      this.dependencies.repository.transact(() => {
        const fresh = this.readEvaluationInput(input.inputRef);
        return (
          fresh !== null &&
          fresh.sourceRevisionId === query.sourceRevisionId &&
          fresh.taskText === query.taskText &&
          fresh.cwd === query.cwd &&
          this.evidenceStillCurrent(exactItems)
        );
      });
    if (!stillCurrent()) return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    const qaPlan = qa
      ? this.dependencies.evidenceAnswer.evaluationQualificationPlan({
          mode: evidenceAnswerRetrievalMode(input.selection.retrievalTrace),
          policyPayloadDigest: input.policyPayloadDigest,
          ...(input.profileRef === undefined ? {} : { profileRef: input.profileRef }),
        })
      : null;
    if (qa && qaPlan?.state !== 'QUALIFIED') return { state: 'INPUT_UNAVAILABLE', reason: 'QA_QUALIFICATION_REQUIRED' };
    const answer =
      qa && qaPlan?.state === 'QUALIFIED'
        ? await this.dependencies.evidenceAnswer.previewAnswer({
            question: buildTaskQuery(query.taskText).text,
            sourceIds: [query.sourceId],
            retrievalTrace: input.selection.retrievalTrace,
            candidates: rendered.includedCandidates,
            deadlineMs: input.deadlineMs,
            signal: input.signal,
            recheck: async () => stillCurrent(),
            attempt: input.attempt,
            policyPayloadDigest: input.policyPayloadDigest,
            profileRef: qaPlan.profileRef,
          })
        : ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'PERMISSION_REQUIRED' } as const);
    if (!stillCurrent()) return { state: 'INPUT_UNAVAILABLE', reason: 'SELECTOR_CUT_STALE' };
    if (qa && answer.kind === 'EVIDENCE_LIST_ONLY')
      return answer.reasonCode === 'MODEL_FAILURE'
        ? { state: 'HARD_FAILURE', reason: 'QA_MODEL_FAILURE' }
        : { state: 'INPUT_UNAVAILABLE', reason: `QA_${answer.reasonCode}` };
    const protectedList = rendered.includedCandidates
      .filter(({ revision }) => isProtectedContextCandidate(revision))
      .map(({ revision }) => renderContextLine(revision))
      .join('');
    const final = renderContextContent(
      answer,
      rendered.evidenceList,
      protectedList.length === 0 ? '' : `${CONTEXT_LIST_HEADER}${protectedList}`,
      query.outputBudgetChars,
    );
    if (qa && final.answer.kind === 'EVIDENCE_LIST_ONLY') return { state: 'HARD_FAILURE', reason: 'QA_OUTPUT_BUDGET' };
    return {
      state: 'READY',
      content: final.content,
      answerKind: final.answer.kind,
      revisionIds: rendered.items.map((item) => item.revisionId),
      ordinaryChars: rendered.ordinaryChars,
      evidenceSources: [
        ...new Map(
          rendered.includedCandidates.flatMap(({ evidenceSpans }) =>
            evidenceSpans.map(({ sourceId, sourceRevisionId }) => [JSON.stringify([sourceId, sourceRevisionId]), { sourceId, sourceRevisionId }] as const),
          ),
        ).values(),
      ],
    };
  }

  protected assertBeforeDeadline(deadlineMs: number): void {
    if (this.dependencies.deadlineNowMs() >= deadlineMs) {
      throw new ContextDeadlineExceeded();
    }
  }

  protected evidenceStillCurrent(items: readonly Pick<ContextPackItem, 'cognitionId' | 'revisionId' | 'evidenceSpans'>[]): boolean {
    const currentEvidence = this.dependencies.evidencePackager.package(items.map(({ revisionId, cognitionId }) => ({ revisionId, cognitionId })));
    return (
      currentEvidence.length === items.length &&
      currentEvidence.every((candidate, index) => sameContextEvidenceSpans(candidate.evidenceSpans, items[index]?.evidenceSpans ?? []))
    );
  }
}
