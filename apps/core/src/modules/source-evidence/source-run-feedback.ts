import { randomUUID } from 'node:crypto';
import type { RunFeedbackSourceRecord } from './source-evidence-contract.js';
import type { SourceEvidenceRepository, UserCommandTypedKind } from './source-evidence-persistence-contract.js';
import { sourceDigest, SourceEvidenceStateCorrupt, stableOriginKey, unicodeScalarLength, sourceTextLineCount } from './source-evidence-values.js';
import { encodeTaskOutcomeFeedback, TaskOutcomeFeedbackV1Schema, type TaskOutcomeFeedbackV1 } from './task-outcome-feedback.js';
import { encodePairedComparisonJudgment, type PairedComparisonJudgmentV1 } from './paired-comparison-judgment.js';
import { encodeNudgeFeedback, type NudgeFeedbackV1 } from './nudge-feedback.js';
import { encodeAcceptabilityJudgment, type AcceptabilityJudgmentV1 } from './acceptability-judgment.js';
import { encodeControlledContextInput, type ControlledContextInputV1 } from './controlled-context-input.js';

export class RunFeedbackInvalid extends Error {
  readonly code = 'RUN_FEEDBACK_INVALID';
  constructor(detail: string) {
    super(detail);
    this.name = 'RunFeedbackInvalid';
  }
}

export class RunFeedbackConflict extends Error {
  readonly code = 'RUN_FEEDBACK_CONFLICT';
  constructor() {
    super('The command id is already bound to different feedback');
    this.name = 'RunFeedbackConflict';
  }
}

/** SourceEvidence-owned feedback capture, revision, content, and exact span. */
export class SourceRunFeedback {
  constructor(private readonly repository: SourceEvidenceRepository) {}

  allocateSourceId(): string {
    return randomUUID();
  }

  textSha256(text: string): string {
    const scalarLength = unicodeScalarLength(text);
    if (scalarLength === null || scalarLength < 1 || scalarLength > 4_000) {
      throw new RunFeedbackInvalid('Feedback must contain 1-4000 Unicode scalar values');
    }
    return sourceDigest(Buffer.from(text, 'utf8'));
  }

  typedText(feedback: TaskOutcomeFeedbackV1): string {
    try {
      return encodeTaskOutcomeFeedback(feedback);
    } catch {
      throw new RunFeedbackInvalid('Task outcome feedback must be valid and at most 8 KiB');
    }
  }

  pairedJudgmentText(judgment: PairedComparisonJudgmentV1): string {
    try {
      return encodePairedComparisonJudgment(judgment);
    } catch {
      throw new RunFeedbackInvalid('Paired comparison judgment must be valid and at most 8 KiB');
    }
  }

  nudgeFeedbackText(feedback: NudgeFeedbackV1): string {
    try {
      return encodeNudgeFeedback(feedback);
    } catch {
      throw new RunFeedbackInvalid('Nudge feedback must be valid and at most 8 KiB');
    }
  }

  acceptabilityJudgmentText(judgment: AcceptabilityJudgmentV1): string {
    try {
      return encodeAcceptabilityJudgment(judgment);
    } catch {
      throw new RunFeedbackInvalid('Acceptability judgment must be valid and at most 8 KiB');
    }
  }

  controlledContextInputText(input: ControlledContextInputV1): string {
    try {
      return encodeControlledContextInput(input);
    } catch {
      throw new RunFeedbackInvalid('Controlled Context input must be valid and at most 8 KiB');
    }
  }

  resolveControlledContextSource(input: {
    readonly userId: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
  }): { readonly agentRegistrationId: string; readonly nativeSessionId: string; readonly committedAtMs: number } | null {
    const source = this.repository.findSourceById(input.sourceId);
    const revision = this.repository.findRevisionById(input.sourceRevisionId);
    const span = this.repository.findSpanJoinsByIds([input.evidenceSpanId])[0];
    if (
      source?.userId !== input.userId ||
      source.sourceKind !== 'AGENT_CONVERSATION' ||
      source.lifecycleState !== 'ACTIVE' ||
      source.originAgentId === null ||
      source.nativeSessionId === null ||
      revision?.sourceId !== input.sourceId ||
      revision.revisionKind !== 'USER_PROMPT_SUBMITTED' ||
      revision.completeness !== 'COMPLETE' ||
      revision.cwdHint === null ||
      span?.sourceRevisionId !== input.sourceRevisionId ||
      span.sourceId !== input.sourceId ||
      span.role !== 'USER' ||
      !this.repository.isSourceRevisionAvailable(input.sourceId, input.sourceRevisionId)
    )
      return null;
    return { agentRegistrationId: source.originAgentId, nativeSessionId: source.nativeSessionId, committedAtMs: revision.committedAtMs };
  }

  findCommand(
    userId: string,
    commandId: string,
  ): {
    readonly record: RunFeedbackSourceRecord;
    readonly fingerprint: string | null;
    readonly feedbackId: string | null;
    readonly typedKind: UserCommandTypedKind;
  } | null {
    const receipt = this.repository.findUserCommandReceipt(commandId);
    if (receipt === null) return null;
    const source = this.repository.findSourceById(receipt.sourceId);
    if (source === null || source.userId !== userId) throw new SourceEvidenceStateCorrupt();
    const revision = this.repository.findRevisionById(receipt.sourceRevisionId);
    const join = this.repository.findSpanJoinsByIds([receipt.evidenceSpanId])[0];
    const span = join === undefined ? null : { evidenceSpanId: join.evidenceSpanId };
    const evidence = join === undefined ? null : { evidenceId: join.evidenceId };
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObjectIdentity(revision.contentId);
    if (
      revision?.sourceId !== source.sourceId ||
      join?.sourceRevisionId !== revision?.sourceRevisionId ||
      evidence === null ||
      span === null ||
      content === null
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      fingerprint: receipt.commandFingerprint,
      feedbackId: receipt.feedbackId,
      typedKind: receipt.typedKind,
      record: {
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        textSha256: content.sha256,
        lifecycleState: source.lifecycleState,
      },
    };
  }

  findFeedback(userId: string, feedbackId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'TASK_OUTCOME_FEEDBACK', feedbackId);
  }

  findPairedJudgment(userId: string, judgmentId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'PAIRED_COMPARISON_JUDGMENT', judgmentId);
  }

  findNudgeFeedback(userId: string, feedbackId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'NUDGE_FEEDBACK', feedbackId);
  }

  findAcceptabilityJudgment(userId: string, judgmentId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'ACCEPTABILITY_JUDGMENT', judgmentId);
  }

  findCognitionCorrection(userId: string, commandId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'COGNITION_CORRECTION', commandId);
  }

  findJudgmentStandardCommand(userId: string, commandId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'JUDGMENT_STANDARD_COMMAND', commandId);
  }

  findJudgmentReviewAnswer(userId: string, commandId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'JUDGMENT_REVIEW_ANSWER', commandId);
  }

  findExternalSearchApproval(userId: string, commandId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'EXTERNAL_SEARCH_APPROVAL', commandId);
  }

  findExternalSearchRequest(userId: string, commandId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, 'EXTERNAL_SEARCH_REQUEST', commandId);
  }

  findProblemCommand(
    userId: string,
    kind: 'PROBLEM_GOAL' | 'PROBLEM_OBSERVATION' | 'PROBLEM_OUTCOME' | 'PROBLEM_ASSOCIATION',
    commandId: string,
  ): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    return this.findVersionedCommand(userId, kind, commandId);
  }

  readEvolutionCorrection(commandId: string): string | null {
    const payload = this.repository.readEvolutionCorrectionBody(commandId);
    if (payload === null) return null;
    const text = payload.toString('utf8');
    const length = unicodeScalarLength(text);
    if (!Buffer.from(text, 'utf8').equals(payload) || length === null || length < 1 || length > 4_000) throw new SourceEvidenceStateCorrupt();
    return text;
  }

  readEvolutionFeedback(
    commandId: string,
  ): Pick<
    TaskOutcomeFeedbackV1,
    'feedbackId' | 'runIds' | 'primaryExposureId' | 'contextHelpfulness' | 'taskOutcome' | 'reasonCodes' | 'itemJudgments'
  > | null {
    const payload = this.repository.readEvolutionFeedbackBody(commandId);
    if (payload === null) return null;
    const feedback = TaskOutcomeFeedbackV1Schema.parse(JSON.parse(payload.toString('utf8')));
    return {
      feedbackId: feedback.feedbackId,
      runIds: feedback.runIds,
      primaryExposureId: feedback.primaryExposureId,
      contextHelpfulness: feedback.contextHelpfulness,
      taskOutcome: feedback.taskOutcome,
      reasonCodes: feedback.reasonCodes,
      itemJudgments: feedback.itemJudgments,
    };
  }

  private findVersionedCommand(
    userId: string,
    origin: string,
    identity: string,
  ): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    const source = this.repository.findSourceByStableOrigin({
      userId,
      sourceKind: 'USER_COMMAND',
      stableOriginKey: stableOriginKey('USER_COMMAND', [origin, identity]),
    });
    if (source === null) return null;
    const revision = this.repository.findLatestRevision(source.sourceId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const span = evidence === null ? null : this.repository.findSpansByEvidence(evidence.evidenceId)[0];
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObjectIdentity(revision.contentId);
    if (revision === null || evidence === null || span === undefined || span === null || content === null) throw new SourceEvidenceStateCorrupt();
    return {
      revisionSeq: revision.revisionSeq,
      record: {
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        textSha256: content.sha256,
        lifecycleState: source.lifecycleState,
      },
    };
  }

  find(userId: string, commandId: string): RunFeedbackSourceRecord | null {
    const source = this.repository.findSourceByStableOrigin({
      userId,
      sourceKind: 'USER_COMMAND',
      stableOriginKey: stableOriginKey('USER_COMMAND', ['RUN_FEEDBACK', commandId]),
    });
    if (source === null) return null;
    const revision = this.repository.findLatestRevision(source.sourceId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const span = evidence === null ? null : (this.repository.findSpansByEvidence(evidence.evidenceId)[0] ?? null);
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObjectIdentity(revision.contentId);
    if (revision === null || evidence === null || span === null || content === null) throw new SourceEvidenceStateCorrupt();
    return {
      sourceId: source.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceId: evidence.evidenceId,
      evidenceSpanId: span.evidenceSpanId,
      textSha256: content.sha256,
      lifecycleState: source.lifecycleState,
    };
  }

  bindAcceptedProblemReference(input: {
    readonly userId: string;
    readonly commandId: string;
    readonly typedKind: 'PROBLEM_GOAL_V1' | 'PROBLEM_OBSERVATION_V1' | 'PROBLEM_OUTCOME_V1';
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly fingerprint: string;
  }): void {
    const previous = this.repository.findUserCommandReceipt(input.commandId);
    if (previous !== null) {
      if (
        previous.typedKind !== input.typedKind ||
        previous.commandFingerprint !== input.fingerprint ||
        previous.sourceId !== input.sourceId ||
        previous.sourceRevisionId !== input.sourceRevisionId ||
        previous.evidenceSpanId !== input.evidenceSpanId
      ) {
        throw new RunFeedbackConflict();
      }
      return;
    }
    const source = this.repository.findSourceById(input.sourceId);
    const span = this.repository.findSpanJoinsByIds([input.evidenceSpanId])[0];
    if (
      source?.userId !== input.userId ||
      source.lifecycleState !== 'ACTIVE' ||
      span?.sourceId !== input.sourceId ||
      span.sourceRevisionId !== input.sourceRevisionId ||
      span.role !== 'USER' ||
      !this.repository.isSourceRevisionAvailable(input.sourceId, input.sourceRevisionId)
    ) {
      throw new RunFeedbackInvalid('The accepted USER source reference is unavailable');
    }
    this.repository.insertUserCommandReceipt({
      commandId: input.commandId,
      feedbackId: input.commandId,
      typedKind: input.typedKind,
      sourceId: input.sourceId,
      sourceRevisionId: input.sourceRevisionId,
      evidenceSpanId: input.evidenceSpanId,
      commandFingerprint: input.fingerprint,
      originRunId: null,
      createdAtMs: Date.now(),
    });
  }

  record(input: {
    readonly sourceId: string;
    readonly userId: string;
    readonly commandId: string;
    readonly text: string;
    readonly permissionGeneration: number;
    readonly originRunId?: string;
    readonly feedbackId?: string;
    readonly judgmentId?: string;
    readonly acceptabilityJudgmentId?: string;
    readonly nudgeFeedbackId?: string;
    readonly controlledInputId?: string;
    readonly correctionId?: string;
    readonly judgmentStandardCommandId?: string;
    readonly judgmentReviewAnswerId?: string;
    readonly externalSearchApprovalId?: string;
    readonly externalSearchRequestId?: string;
    readonly problemAssociationCommandId?: string;
    readonly problemGoalCommandId?: string;
    readonly problemObservationCommandId?: string;
    readonly problemOutcomeCommandId?: string;
    readonly expectedFeedbackRevision?: number;
    readonly fingerprint?: string;
  }): { readonly record: RunFeedbackSourceRecord; readonly created: boolean } {
    const payload = Buffer.from(input.text, 'utf8');
    if (
      [
        input.feedbackId,
        input.judgmentId,
        input.acceptabilityJudgmentId,
        input.nudgeFeedbackId,
        input.controlledInputId,
        input.correctionId,
        input.judgmentStandardCommandId,
        input.judgmentReviewAnswerId,
        input.externalSearchApprovalId,
        input.externalSearchRequestId,
        input.problemAssociationCommandId,
        input.problemGoalCommandId,
        input.problemObservationCommandId,
        input.problemOutcomeCommandId,
      ].filter((id) => id !== undefined).length > 1
    ) {
      throw new RunFeedbackInvalid('Ambiguous typed command');
    }
    let typedKind: UserCommandTypedKind = 'PLAIN';
    let typedIdentity: string | undefined;
    let typedOrigin: string | undefined;
    let previous: { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null = null;
    if (input.feedbackId !== undefined) {
      typedKind = 'TASK_OUTCOME_V1';
      typedIdentity = input.feedbackId;
      typedOrigin = 'TASK_OUTCOME_FEEDBACK';
      previous = this.findFeedback(input.userId, input.feedbackId);
    } else if (input.judgmentId !== undefined) {
      typedKind = 'PAIRED_COMPARISON_V1';
      typedIdentity = input.judgmentId;
      typedOrigin = 'PAIRED_COMPARISON_JUDGMENT';
      previous = this.findPairedJudgment(input.userId, input.judgmentId);
    } else if (input.acceptabilityJudgmentId !== undefined) {
      typedKind = 'ACCEPTABILITY_V1';
      typedIdentity = input.acceptabilityJudgmentId;
      typedOrigin = 'ACCEPTABILITY_JUDGMENT';
      previous = this.findAcceptabilityJudgment(input.userId, input.acceptabilityJudgmentId);
    } else if (input.nudgeFeedbackId !== undefined) {
      typedKind = 'NUDGE_FEEDBACK_V1';
      typedIdentity = input.nudgeFeedbackId;
      typedOrigin = 'NUDGE_FEEDBACK';
      previous = this.findNudgeFeedback(input.userId, input.nudgeFeedbackId);
    } else if (input.controlledInputId !== undefined) {
      typedKind = 'CONTROLLED_CONTEXT_INPUT';
      typedIdentity = input.controlledInputId;
      typedOrigin = 'CONTROLLED_CONTEXT_INPUT';
    } else if (input.correctionId !== undefined) {
      typedKind = 'COGNITION_CORRECTION_V1';
      typedIdentity = input.correctionId;
      typedOrigin = 'COGNITION_CORRECTION';
      previous = this.findCognitionCorrection(input.userId, input.correctionId);
    } else if (input.judgmentStandardCommandId !== undefined) {
      typedKind = 'JUDGMENT_STANDARD_COMMAND_V1';
      typedIdentity = input.judgmentStandardCommandId;
      typedOrigin = 'JUDGMENT_STANDARD_COMMAND';
      previous = this.findJudgmentStandardCommand(input.userId, input.judgmentStandardCommandId);
    } else if (input.judgmentReviewAnswerId !== undefined) {
      typedKind = 'JUDGMENT_REVIEW_ANSWER_V1';
      typedIdentity = input.judgmentReviewAnswerId;
      typedOrigin = 'JUDGMENT_REVIEW_ANSWER';
      previous = this.findJudgmentReviewAnswer(input.userId, input.judgmentReviewAnswerId);
    } else if (input.externalSearchApprovalId !== undefined) {
      typedKind = 'EXTERNAL_SEARCH_APPROVAL_V1';
      typedIdentity = input.externalSearchApprovalId;
      typedOrigin = 'EXTERNAL_SEARCH_APPROVAL';
      previous = this.findExternalSearchApproval(input.userId, input.externalSearchApprovalId);
    } else if (input.externalSearchRequestId !== undefined) {
      typedKind = 'EXTERNAL_SEARCH_REQUEST_V1';
      typedIdentity = input.externalSearchRequestId;
      typedOrigin = 'EXTERNAL_SEARCH_REQUEST';
      previous = this.findExternalSearchRequest(input.userId, input.externalSearchRequestId);
    } else if (input.problemAssociationCommandId !== undefined) {
      typedKind = 'PROBLEM_ASSOCIATION_V1';
      typedIdentity = input.problemAssociationCommandId;
      typedOrigin = 'PROBLEM_ASSOCIATION';
      previous = this.findProblemCommand(input.userId, 'PROBLEM_ASSOCIATION', input.problemAssociationCommandId);
    } else if (input.problemGoalCommandId !== undefined) {
      typedKind = 'PROBLEM_GOAL_V1';
      typedIdentity = input.problemGoalCommandId;
      typedOrigin = 'PROBLEM_GOAL';
      previous = this.findProblemCommand(input.userId, 'PROBLEM_GOAL', input.problemGoalCommandId);
    } else if (input.problemObservationCommandId !== undefined) {
      typedKind = 'PROBLEM_OBSERVATION_V1';
      typedIdentity = input.problemObservationCommandId;
      typedOrigin = 'PROBLEM_OBSERVATION';
      previous = this.findProblemCommand(input.userId, 'PROBLEM_OBSERVATION', input.problemObservationCommandId);
    } else if (input.problemOutcomeCommandId !== undefined) {
      typedKind = 'PROBLEM_OUTCOME_V1';
      typedIdentity = input.problemOutcomeCommandId;
      typedOrigin = 'PROBLEM_OUTCOME';
      previous = this.findProblemCommand(input.userId, 'PROBLEM_OUTCOME', input.problemOutcomeCommandId);
    }
    const typed = typedKind !== 'PLAIN';
    const exactTextCommand = [
      'COGNITION_CORRECTION_V1',
      'JUDGMENT_STANDARD_COMMAND_V1',
      'JUDGMENT_REVIEW_ANSWER_V1',
      'EXTERNAL_SEARCH_APPROVAL_V1',
      'EXTERNAL_SEARCH_REQUEST_V1',
      'PROBLEM_ASSOCIATION_V1',
      'PROBLEM_GOAL_V1',
      'PROBLEM_OBSERVATION_V1',
      'PROBLEM_OUTCOME_V1',
    ].includes(typedKind);
    let textSha256: string;
    if (exactTextCommand) {
      if (typedIdentity !== input.commandId) throw new RunFeedbackInvalid('User source must name its exact command');
      textSha256 = this.textSha256(input.text);
    } else if (typed) {
      let payload: unknown;
      try {
        payload = JSON.parse(input.text);
      } catch {
        throw new RunFeedbackInvalid('Typed user command must be valid JSON');
      }
      let canonical: string;
      let identity: string;
      switch (typedKind) {
        case 'PLAIN':
          throw new RunFeedbackInvalid('Typed command kind is missing');
        case 'TASK_OUTCOME_V1':
          canonical = this.typedText(payload as TaskOutcomeFeedbackV1);
          identity = (payload as TaskOutcomeFeedbackV1).feedbackId;
          break;
        case 'PAIRED_COMPARISON_V1':
          canonical = this.pairedJudgmentText(payload as PairedComparisonJudgmentV1);
          identity = (payload as PairedComparisonJudgmentV1).judgmentId;
          break;
        case 'ACCEPTABILITY_V1':
          canonical = this.acceptabilityJudgmentText(payload as AcceptabilityJudgmentV1);
          identity = (payload as AcceptabilityJudgmentV1).judgmentId;
          break;
        case 'NUDGE_FEEDBACK_V1':
          canonical = this.nudgeFeedbackText(payload as NudgeFeedbackV1);
          identity = (payload as NudgeFeedbackV1).feedbackId;
          break;
        case 'CONTROLLED_CONTEXT_INPUT':
          canonical = this.controlledContextInputText(payload as ControlledContextInputV1);
          identity = (payload as ControlledContextInputV1).inputId;
          break;
        default:
          throw new RunFeedbackInvalid('Typed command must use its exact text capture path');
      }
      if (canonical !== input.text || identity !== typedIdentity) {
        throw new RunFeedbackInvalid('Typed user command does not match its command identity');
      }
      textSha256 = sourceDigest(Buffer.from(canonical, 'utf8'));
    } else {
      textSha256 = this.textSha256(input.text);
    }
    if (typed && !exactTextCommand && (previous?.revisionSeq ?? 0) !== input.expectedFeedbackRevision) throw new RunFeedbackConflict();
    const existing = typed ? (previous?.record ?? null) : this.find(input.userId, input.commandId);
    if (exactTextCommand && existing !== null) {
      if (existing.sourceId !== input.sourceId || existing.textSha256 !== textSha256 || existing.lifecycleState !== 'ACTIVE') throw new RunFeedbackConflict();
      return { record: existing, created: false };
    }
    if (!typed && existing !== null) {
      if (existing.sourceId !== input.sourceId || existing.textSha256 !== textSha256) throw new RunFeedbackConflict();
      return { record: existing, created: false };
    }
    if (existing !== null && existing.lifecycleState !== 'ACTIVE') throw new RunFeedbackConflict();
    const nowMs = Date.now();
    const source =
      existing === null
        ? this.repository.insertSource({
            conversationCaptureGeneration: 0,
            sourceId: input.sourceId,
            userId: input.userId,
            sourceKind: 'USER_COMMAND',
            stableOriginKey: stableOriginKey('USER_COMMAND', typedOrigin === undefined ? ['RUN_FEEDBACK', input.commandId] : [typedOrigin, typedIdentity!]),
            originAgentId: null,
            connectorInstallationId: null,
            nativeSessionId: null,
            organization: {
              displayName:
                input.problemAssociationCommandId !== undefined
                  ? 'Problem association correction'
                  : input.judgmentStandardCommandId !== undefined
                    ? 'Judgment standard command'
                    : input.judgmentReviewAnswerId !== undefined
                      ? 'Judgment review answer'
                      : input.externalSearchApprovalId !== undefined
                        ? 'External search authorization'
                        : input.externalSearchRequestId !== undefined
                          ? 'External evidence request'
                          : input.problemGoalCommandId !== undefined
                            ? 'Problem goal'
                            : input.problemObservationCommandId !== undefined
                              ? 'Problem observation'
                              : input.problemOutcomeCommandId !== undefined
                                ? 'Problem outcome'
                                : input.correctionId !== undefined
                                  ? 'Cognition correction'
                                  : input.controlledInputId !== undefined
                                    ? 'Controlled Context input'
                                    : input.nudgeFeedbackId === undefined
                                      ? 'Run feedback'
                                      : 'Improvement feedback',
              observedPathHint: null,
            },
          })
        : this.repository.findSourceById(existing.sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    const contentId = this.repository.insertContentObject(textSha256, payload);
    const revision = this.repository.insertRevision({
      sourceId: source.sourceId,
      parentSourceRevisionId: existing?.sourceRevisionId ?? null,
      revisionSeq: (previous?.revisionSeq ?? 0) + 1,
      revisionKind: 'USER_COMMAND_RECORDED',
      completeness: 'COMPLETE',
      origin: 'LIVE',
      contentId,
      cwdHint: null,
      nativeTurnId: null,
      permissionGeneration: input.permissionGeneration,
      deletionGenerationObserved: 0,
      occurredAtMs: nowMs,
      capturedAtMs: nowMs,
      committedAtMs: nowMs,
    });
    const evidence = this.repository.insertEvidence({
      sourceRevisionId: revision.sourceRevisionId,
      role: 'USER',
      fragmentOrdinal: 0,
      agentRegistrationId: null,
      createdAtMs: nowMs,
    });
    const span = this.repository.insertEvidenceSpans([
      {
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: payload.byteLength,
        quoteSha256: textSha256,
        lineStart: 1,
        lineEnd: sourceTextLineCount(input.text),
        createdAtMs: nowMs,
      },
    ])[0];
    if (span === undefined) throw new SourceEvidenceStateCorrupt();
    this.repository.insertUserCommandReceipt({
      commandId: input.commandId,
      feedbackId: typedIdentity ?? null,
      typedKind,
      sourceId: source.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceSpanId: span.evidenceSpanId,
      commandFingerprint: input.fingerprint ?? textSha256,
      originRunId: input.originRunId ?? null,
      createdAtMs: nowMs,
    });
    return {
      created: true,
      record: {
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        textSha256,
        lifecycleState: source.lifecycleState,
      },
    };
  }
}
