import { createHash } from 'node:crypto';
import type { StoredJudgmentSignal, StoredUserReferenceFact } from '../adapters/sqlite/cognition-judgment-signal-store.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { JudgmentFeedbackFacts } from '../modules/cognition/judgment-signals.js';
import type { ContextFeedbackItemsPort } from '../modules/context/context-contract.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { RunFeedbackSourceRecord } from '../modules/source-evidence/source-evidence-contract.js';
import { RunFeedbackConflict } from '../modules/source-evidence/source-run-feedback.js';
import type { TaskOutcomeFeedbackV1 } from '../modules/source-evidence/task-outcome-feedback.js';
import type { JudgmentFeedbackObserver } from './judgment-feedback-observer.js';

export type RunFeedbackCheckpoint = 'GRANT_WRITTEN' | 'SOURCE_WRITTEN' | 'LINK_WRITTEN';

export class RunFeedbackRunDeleted extends Error {
  readonly code = 'RUN_FEEDBACK_RUN_DELETED';
}

export class RunFeedbackRunUnknown extends Error {
  readonly code = 'RUN_FEEDBACK_RUN_UNKNOWN';
}

export class RunFeedbackTargetMismatch extends Error {
  readonly code = 'RUN_FEEDBACK_TARGET_MISMATCH';
}

export interface RunFeedbackResult {
  readonly created: boolean;
  readonly state: 'ACTIVE' | 'DELETED';
  readonly runId: string;
  readonly runIds: readonly string[];
  readonly feedbackRevision: number;
  readonly runRevision: number;
  readonly exposureId: string | null;
  readonly commandId: string;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
  readonly judgmentAttribution?: Pick<StoredJudgmentSignal, 'signalId' | 'referenceId' | 'targetRevisionId' | 'presentationPackId' | 'explicitness' | 'kind'>;
  readonly judgmentReference?: Pick<StoredUserReferenceFact, 'referenceId' | 'targetRevisionId' | 'presentationPackId' | 'explicitness'> & {
    readonly targetCognitionId: string;
    readonly targetNormativeText: string;
  };
}

/** One application transaction coordinating the three existing owners. */
export class RunFeedbackCommand {
  constructor(
    private readonly dependencies: {
      readonly transact: <T>(operation: () => T) => T;
      readonly dataLifecycle: DataLifecycle;
      readonly sourceEvidence: SourceEvidence;
      readonly agentRuntime: AgentRuntime;
      readonly context: ContextFeedbackItemsPort;
      readonly invalidateEvolutionCut?: (sourceId: string, runIds: readonly string[]) => void;
      readonly observeEvolutionFeedback?: (input: {
        readonly sourceId: string;
        readonly sourceRevisionId: string;
        readonly feedback: TaskOutcomeFeedbackV1;
      }) => void;
      readonly judgmentFeedback?: JudgmentFeedbackObserver;
      readonly checkpoint?: (checkpoint: RunFeedbackCheckpoint) => void;
    },
  ) {}

  record(
    input:
      | {
          readonly userId: string;
          readonly runId: string;
          readonly exposureId: string | null;
          readonly commandId: string;
          readonly text: string;
        }
      | {
          readonly userId: string;
          readonly runId: string;
          readonly commandId: string;
          readonly expectedFeedbackRevision: number;
          readonly feedback: TaskOutcomeFeedbackV1;
        },
  ): RunFeedbackResult {
    return this.dependencies.transact(() => {
      const typed = 'feedback' in input;
      const text = typed ? this.dependencies.sourceEvidence.runFeedback.typedText(input.feedback) : input.text;
      const runIds = typed ? [...input.feedback.runIds] : [input.runId];
      const exposureId = typed ? input.feedback.primaryExposureId : input.exposureId;
      if (!runIds.includes(input.runId) || runIds.length < 1 || runIds.length > 20 || new Set(runIds).size !== runIds.length) {
        throw new RunFeedbackConflict();
      }
      if (typed && !this.dependencies.context.validateFeedbackItems({ runIds, items: input.feedback.itemJudgments })) {
        throw new RunFeedbackTargetMismatch();
      }
      const textSha256 = typed ? createHash('sha256').update(text).digest('hex') : this.dependencies.sourceEvidence.runFeedback.textSha256(text);
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            kind: typed ? 'TASK_OUTCOME_V1' : 'PLAIN',
            runIds: [...runIds].sort(),
            exposureId,
            textSha256,
            expectedFeedbackRevision: typed ? input.expectedFeedbackRevision : null,
          }),
        )
        .digest('hex');
      let primaryRun = this.dependencies.agentRuntime.findRun(input.runId);
      for (const runId of runIds) {
        if (this.dependencies.dataLifecycle.agentRunDeletionByRunId(runId) !== null) throw new RunFeedbackRunDeleted();
        const target = this.dependencies.agentRuntime.feedback.target(runId, runId === input.runId ? exposureId : null);
        if (target === 'RUN_NOT_FOUND') throw new RunFeedbackRunUnknown();
        if (target === 'TARGET_MISMATCH') throw new RunFeedbackTargetMismatch();
        const run = this.dependencies.agentRuntime.findRun(runId);
        if (run === null) throw new RunFeedbackRunUnknown();
        if (primaryRun === null) primaryRun = run;
        if (run.agentRegistrationId !== primaryRun.agentRegistrationId) throw new RunFeedbackTargetMismatch();
      }

      const existingLinks = this.dependencies.agentRuntime.feedback.findLinks(input.commandId);
      const existingCommand = this.dependencies.sourceEvidence.runFeedback.findCommand(input.userId, input.commandId);
      if (existingLinks.length > 0 || existingCommand !== null) {
        const source = existingCommand?.record;
        const matches =
          existingCommand !== null &&
          source !== undefined &&
          (existingCommand.fingerprint === null ? source.textSha256 === textSha256 : existingCommand.fingerprint === fingerprint) &&
          existingLinks.length === runIds.length &&
          existingLinks.every(
            (link) =>
              runIds.includes(link.runId) &&
              link.exposureId === (link.runId === input.runId ? exposureId : null) &&
              link.sourceId === source.sourceId &&
              link.sourceRevisionId === source.sourceRevisionId &&
              link.evidenceSpanId === source.evidenceSpanId,
          );
        if (!matches) throw new RunFeedbackConflict();
        const run = this.dependencies.agentRuntime.findRun(input.runId);
        if (run === null) throw new RunFeedbackRunDeleted();
        const judgment = typed
          ? undefined
          : this.dependencies.judgmentFeedback?.record({
              runId: input.runId,
              exposureId,
              sourceRevisionId: source.sourceRevisionId,
              userEvidenceSpanId: source.evidenceSpanId,
              replay: true,
            });
        if (judgment?.supersedesReferenceId !== undefined) {
          this.dependencies.invalidateEvolutionCut?.(source.sourceId, runIds);
        }
        return this.result(
          input.runId,
          runIds,
          exposureId,
          input.commandId,
          source,
          run.revision,
          typed ? input.expectedFeedbackRevision + 1 : 1,
          false,
          this.dependencies.judgmentFeedback?.visible(judgment),
        );
      }

      const previous = typed ? this.dependencies.sourceEvidence.runFeedback.findFeedback(input.userId, input.feedback.feedbackId) : null;
      if (typed && (previous?.revisionSeq ?? 0) !== input.expectedFeedbackRevision) throw new RunFeedbackConflict();
      if (previous !== null) {
        const linkedRuns = this.dependencies.agentRuntime.feedback.linkedRunsForSource(previous.record.sourceId);
        if (
          linkedRuns.length !== runIds.length ||
          linkedRuns.some((link) => !runIds.includes(link.runId) || link.exposureId !== (link.runId === input.runId ? exposureId : null))
        ) {
          throw new RunFeedbackConflict();
        }
      }
      const sourceId = previous?.record.sourceId ?? this.dependencies.sourceEvidence.runFeedback.allocateSourceId();
      const grant = this.dependencies.dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: input.userId,
        scope: exactDataUseScope({ source: sourceId, operation: input.commandId }),
      });
      this.dependencies.checkpoint?.('GRANT_WRITTEN');
      const source = this.dependencies.sourceEvidence.runFeedback.record({
        sourceId,
        userId: input.userId,
        commandId: input.commandId,
        text,
        permissionGeneration: grant.generation,
        ...(runIds.length === 1 ? { originRunId: input.runId } : {}),
        ...(typed ? { feedbackId: input.feedback.feedbackId, expectedFeedbackRevision: input.expectedFeedbackRevision } : {}),
        fingerprint,
      });
      this.dependencies.checkpoint?.('SOURCE_WRITTEN');
      let primaryRevision = primaryRun!.revision;
      for (const runId of runIds) {
        const linked = this.dependencies.agentRuntime.feedback.link({
          runId,
          exposureId: runId === input.runId ? exposureId : null,
          commandId: input.commandId,
          sourceId: source.record.sourceId,
          sourceRevisionId: source.record.sourceRevisionId,
          evidenceSpanId: source.record.evidenceSpanId,
        });
        if (typeof linked === 'string') {
          if (linked === 'RUN_NOT_FOUND') throw new RunFeedbackRunUnknown();
          if (linked === 'TARGET_MISMATCH') throw new RunFeedbackTargetMismatch();
          throw new RunFeedbackConflict();
        }
        if (runId === input.runId) primaryRevision = linked.record.revision;
      }
      if (typed) {
        this.dependencies.invalidateEvolutionCut?.(source.record.sourceId, runIds);
        this.dependencies.observeEvolutionFeedback?.({
          sourceId: source.record.sourceId,
          sourceRevisionId: source.record.sourceRevisionId,
          feedback: input.feedback,
        });
      }
      const judgmentFeedback = typed
        ? undefined
        : this.dependencies.judgmentFeedback?.record({
            runId: input.runId,
            exposureId,
            sourceRevisionId: source.record.sourceRevisionId,
            userEvidenceSpanId: source.record.evidenceSpanId,
          });
      this.dependencies.checkpoint?.('LINK_WRITTEN');
      return this.result(
        input.runId,
        runIds,
        exposureId,
        input.commandId,
        source.record,
        primaryRevision,
        typed ? input.expectedFeedbackRevision + 1 : 1,
        true,
        judgmentFeedback,
      );
    });
  }

  private result(
    runId: string,
    runIds: readonly string[],
    exposureId: string | null,
    commandId: string,
    source: RunFeedbackSourceRecord,
    runRevision: number,
    feedbackRevision: number,
    created: boolean,
    judgmentFeedback?: JudgmentFeedbackFacts | null,
  ): RunFeedbackResult {
    return {
      created,
      state: source.lifecycleState === 'ACTIVE' ? 'ACTIVE' : 'DELETED',
      runId,
      runIds,
      runRevision,
      feedbackRevision,
      exposureId,
      commandId,
      sourceId: source.sourceId,
      sourceRevisionId: source.sourceRevisionId,
      evidenceId: source.evidenceId,
      evidenceSpanId: source.evidenceSpanId,
      ...(judgmentFeedback == null
        ? {}
        : {
            judgmentReference: {
              referenceId: judgmentFeedback.reference.referenceId,
              targetRevisionId: judgmentFeedback.reference.targetRevisionId,
              targetCognitionId: judgmentFeedback.targetCognitionId,
              targetNormativeText: judgmentFeedback.targetNormativeText,
              presentationPackId: judgmentFeedback.reference.presentationPackId,
              explicitness: judgmentFeedback.reference.explicitness,
            },
          }),
      ...(judgmentFeedback?.signals[0] === undefined
        ? {}
        : {
            judgmentAttribution: {
              signalId: judgmentFeedback.signals[0].signalId,
              referenceId: judgmentFeedback.signals[0].referenceId,
              targetRevisionId: judgmentFeedback.signals[0].targetRevisionId,
              presentationPackId: judgmentFeedback.signals[0].presentationPackId,
              explicitness: judgmentFeedback.signals[0].explicitness,
              kind: judgmentFeedback.signals[0].kind,
            },
          }),
    };
  }
}
