import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { RunFeedbackSourceRecord } from '../modules/source-evidence/source-evidence-contract.js';
import { RunFeedbackConflict } from '../modules/source-evidence/source-run-feedback.js';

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
  readonly runRevision: number;
  readonly exposureId: string | null;
  readonly commandId: string;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
}

/** One application transaction coordinating the three existing owners. */
export class RunFeedbackCommand {
  constructor(
    private readonly dependencies: {
      readonly transact: <T>(operation: () => T) => T;
      readonly dataLifecycle: DataLifecycle;
      readonly sourceEvidence: SourceEvidence;
      readonly agentRuntime: AgentRuntime;
      readonly checkpoint?: (checkpoint: RunFeedbackCheckpoint) => void;
    },
  ) {}

  record(input: {
    readonly userId: string;
    readonly runId: string;
    readonly exposureId: string | null;
    readonly commandId: string;
    readonly text: string;
  }): RunFeedbackResult {
    return this.dependencies.transact(() => {
      const textSha256 = this.dependencies.sourceEvidence.runFeedback.textSha256(input.text);
      if (this.dependencies.dataLifecycle.agentRunDeletionByRunId(input.runId) !== null) throw new RunFeedbackRunDeleted();
      const target = this.dependencies.agentRuntime.feedback.target(input.runId, input.exposureId);
      if (target === 'RUN_NOT_FOUND') throw new RunFeedbackRunUnknown();
      if (target === 'TARGET_MISMATCH') throw new RunFeedbackTargetMismatch();

      const existingLink = this.dependencies.agentRuntime.feedback.findLink(input.commandId);
      const existingSource = this.dependencies.sourceEvidence.runFeedback.find(input.userId, input.commandId);
      if (existingLink !== null || existingSource !== null) {
        if (
          existingLink === null ||
          existingSource === null ||
          existingLink.runId !== input.runId ||
          existingLink.exposureId !== input.exposureId ||
          existingLink.sourceId !== existingSource.sourceId ||
          existingLink.sourceRevisionId !== existingSource.sourceRevisionId ||
          existingLink.evidenceSpanId !== existingSource.evidenceSpanId ||
          existingSource.textSha256 !== textSha256
        ) {
          throw new RunFeedbackConflict();
        }
        const run = this.dependencies.agentRuntime.findRun(input.runId);
        if (run === null) throw new RunFeedbackRunDeleted();
        return this.result(input, existingSource, run.revision, false);
      }

      const sourceId = this.dependencies.sourceEvidence.runFeedback.allocateSourceId();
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
        text: input.text,
        permissionGeneration: grant.generation,
      });
      this.dependencies.checkpoint?.('SOURCE_WRITTEN');
      const linked = this.dependencies.agentRuntime.feedback.link({
        runId: input.runId,
        exposureId: input.exposureId,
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
      this.dependencies.checkpoint?.('LINK_WRITTEN');
      return this.result(input, source.record, linked.record.revision, true);
    });
  }

  private result(
    input: { readonly runId: string; readonly exposureId: string | null; readonly commandId: string },
    source: RunFeedbackSourceRecord,
    runRevision: number,
    created: boolean,
  ): RunFeedbackResult {
    return {
      created,
      state: source.lifecycleState === 'ACTIVE' ? 'ACTIVE' : 'DELETED',
      runId: input.runId,
      runRevision,
      exposureId: input.exposureId,
      commandId: input.commandId,
      sourceId: source.sourceId,
      sourceRevisionId: source.sourceRevisionId,
      evidenceId: source.evidenceId,
      evidenceSpanId: source.evidenceSpanId,
    };
  }
}
