import type { AgentRunControlsRepository } from './agent-run-controls.js';
import type { AgentRunFeedbackRepository } from './agent-run-feedback.js';
import type {
  CommittedContextDeliveryOutcome,
  ContextDeliveryResult,
  ContextExposureRecord,
  NewRunRecord,
  RunCoordinationRecord,
  RunFactLinkRecord,
  RunHistoryPage,
  RunInspection,
} from './agent-runtime-contract.js';

/** AgentRuntime persistence seam; implementations may only mutate ar_* state. */
export interface ExposureSettlementInput {
  runId: string;
  exposureId: string;
  outcome: CommittedContextDeliveryOutcome;
  detailCode: string | null;
  contextPackIdentity: string | null;
  durationMs: number;
}

export interface AgentRuntimeRepository {
  readonly runFeedback: AgentRunFeedbackRepository;
  readonly runControls: AgentRunControlsRepository;
  transact<T>(operation: () => T): T;
  currentRestoreEpoch(): number;
  /** Ensures one content-free live Run without creating a Context Exposure. */
  ensureRun(record: NewRunRecord, runIsDeleted: (runKey: string) => boolean): { readonly record: RunCoordinationRecord; readonly changed: boolean };
  /** Transaction A: ensures the Run and its one INITIAL PREPARING Exposure. */
  beginInitialExposure(
    record: NewRunRecord,
    exposureId: string,
    runIsDeleted: (runKey: string) => boolean,
  ): {
    readonly record: RunCoordinationRecord;
    readonly exposureId: string;
    readonly requestId: string;
    readonly createdExposure: boolean;
    readonly settled: ContextDeliveryResult | null;
  };
  beginExplicitExposure(input: {
    readonly runId: string;
    readonly exposureId: string;
    readonly requestId: string;
    readonly baseExposureId: string;
    readonly requestFingerprint: string;
    readonly contextPermissionGeneration: number;
    readonly deletionGenerationObserved: number;
    readonly conversationCaptureGeneration: number;
    readonly agentSessionGeneration: number;
  }): {
    readonly record: RunCoordinationRecord;
    readonly exposureId: string;
    readonly requestId: string;
    readonly createdExposure: boolean;
    readonly settled: ContextDeliveryResult | null;
  };
  findRunById(runId: string): RunCoordinationRecord | null;
  listRunsPage(input: {
    readonly agentRegistrationId: string | null;
    readonly state: 'OPEN' | 'ENDED' | null;
    readonly after: { readonly createdAtMs: number; readonly runId: string } | null;
    readonly limit: number;
  }): RunHistoryPage;
  latestExposuresForRuns(runIds: readonly string[]): ReadonlyMap<string, ContextExposureRecord>;
  feedbackCountsForRuns(runIds: readonly string[]): ReadonlyMap<string, number>;
  sourceFamiliesForRuns(runIds: readonly string[]): readonly { readonly runId: string; readonly sourceId: string }[] | null;
  sourceNativeSessionKeys(sourceId: string): readonly string[] | null;
  inspectRun(runId: string, factLimit: number): RunInspection | null;
  listRunFactsPage(input: {
    readonly runId: string;
    readonly after: { readonly createdAtMs: number; readonly linkId: string } | null;
    readonly limit: number;
  }): { readonly facts: readonly RunFactLinkRecord[]; readonly nextCursor: { readonly createdAtMs: number; readonly linkId: string } | null } | null;
  deletionImpact(runId: string): { readonly exposureCount: number; readonly factLinkCount: number; readonly retainedSourceCount: number } | null;
  deleteRunBatch(runId: string, factLimit: number): boolean;
  /** Settles one PREPARING Exposure in its own short transaction. */
  settleExposure(input: ExposureSettlementInput): ContextDeliveryResult;
  /** Transaction B hook, called inside Context's Pack transaction. */
  settleExposureInContextTransaction(input: {
    runId: string;
    exposureId: string;
    outcome: 'PREPARED' | 'EMPTY';
    contextPackIdentity: string;
    durationMs: number;
    includedRevisionRefs: readonly {
      readonly cognitionId: string;
      readonly cognitiveRevisionId: string;
      readonly ordinal: number;
    }[];
  }): ContextDeliveryResult;
  findDeliveryByExposureId(exposureId: string): ContextDeliveryResult | null;
  exposureAuthorization(exposureId: string): {
    readonly contextPermissionGeneration: number;
    readonly deletionGenerationObserved: number;
    readonly conversationCaptureGeneration: number;
    readonly agentSessionGeneration: number;
  } | null;
  linkSourceFact(input: {
    kind: 'SOURCE_TURN' | 'SOURCE_RESULT';
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    sourceId: string;
    sourceRevisionId: string;
    evidenceSpanId: string;
  }): boolean;
  observeRunBoundary(
    input: {
      agentRegistrationId: string;
      connectorInstallationId: string;
      agentSessionGeneration: number;
      nativeSessionId: string;
      nativeTurnId: string;
      eventId: string;
      boundary: 'TERMINAL' | 'CONTINUATION_REQUESTED' | 'UNKNOWN';
      observedAtMs: number;
    },
    runIsDeleted?: (runKey: string) => boolean,
  ): { record: RunCoordinationRecord; changed: boolean } | null;
  reportContextHandoff(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    runId: string;
    exposureId: string;
    reportId: string;
    handoff: 'REPORTED' | 'FAILED';
    observedAtMs: number;
  }): {
    outcome: 'RECORDED' | 'ALREADY_RECORDED' | 'REPORT_CONFLICT' | 'RUN_NOT_FOUND' | 'EXPOSURE_NOT_FOUND' | 'NOT_APPLICABLE';
    handoff: ContextDeliveryResult['handoff'] | null;
  };
  detachAllOpenRuns(): number;
  detachRunsForAgentSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    activeNativeSessionIds: readonly string[];
  }): number;
}
