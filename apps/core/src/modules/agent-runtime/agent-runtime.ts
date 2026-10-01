import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type {
  CommittedContextDeliveryOutcome,
  ContextDeliveryResult,
  ContextExposureRecord,
  RunCoordinationRecord,
  RunFactLinkRecord,
  RunHistoryPage,
  RunInspection,
  RunStopResult,
  NewRunRecord,
  ContextPolicySnapshot,
  BeginTurnInput,
  EnsureNativeRunInput,
  ExplicitContextRequestInput,
  InitialContextEligibilitySnapshot,
  TurnDelivery,
  TransientContextTimeout,
  ContextRunBudgetSnapshot,
} from './agent-runtime-contract.js';
import { ContextCommitRejected } from '../context/context-errors.js';
import {
  CONTEXT_HARD_TIMEOUT_MS_DEFAULT,
  CONTEXT_MAX_ITEMS_DEFAULT,
  CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT,
  ContextDeadlineExceeded,
  ContextIndexStale,
  ContextSelectionRejected,
  ContextSelectionUnavailable,
  type ContextPort,
  type ContextSelectionPolicy,
  type PreparedContextPack,
} from '../context/context-contract.js';
import type { ContextExplanationSummary } from '../context/context-contract.js';
import { AgentRunFeedback, type AgentRunFeedbackRepository } from './agent-run-feedback.js';
import { AgentRunControls, type AgentRunControlsRepository } from './agent-run-controls.js';
import type { AgentRunDeletionOperation } from '../data-lifecycle/data-lifecycle.js';
import { explicitContextRequestFingerprint, nativeRunKey, nativeTurnCoordinationId } from './agent-runtime-identity.js';
import {
  AgentRuntimeCommitRejected,
  AgentRuntimeExposureSettlementLost,
  AgentRuntimeInitialContextIneligible,
  AgentRuntimeRunDeleted,
  AgentRuntimeRunUnknown,
  AgentRuntimeStateCorrupt,
} from './agent-runtime-errors.js';
export type {
  NewRunRecord,
  ContextPolicySnapshot,
  BeginTurnInput,
  EnsureNativeRunInput,
  ExplicitContextRequestInput,
  InitialContextEligibilitySnapshot,
  TurnDelivery,
  TransientContextTimeout,
  ContextRunBudgetSnapshot,
} from './agent-runtime-contract.js';
export {
  AgentRuntimeCommitRejected,
  AgentRuntimeContextBaseMismatch,
  AgentRuntimeContextRefreshLimitReached,
  AgentRuntimeContextRequestConflict,
  AgentRuntimeContextRequestInFlight,
  AgentRuntimeExposureSettlementLost,
  AgentRuntimeInitialContextIneligible,
  AgentRuntimeRunDeleted,
  AgentRuntimeRunUnknown,
  AgentRuntimeStateCorrupt,
} from './agent-runtime-errors.js';

/** AgentRuntime persistence seam; implementations may only mutate ar_* state. */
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
  settleExposure(input: {
    runId: string;
    exposureId: string;
    outcome: CommittedContextDeliveryOutcome;
    detailCode: string | null;
    contextPackIdentity: string | null;
    durationMs: number;
  }): ContextDeliveryResult;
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
  observeRunBoundary(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    nativeSessionId: string;
    nativeTurnId: string;
    eventId: string;
    boundary: 'TERMINAL' | 'CONTINUATION_REQUESTED' | 'UNKNOWN';
    observedAtMs: number;
  }): { record: RunCoordinationRecord; changed: boolean } | null;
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

type NoPackDelivery = {
  readonly outcome: 'TIMEOUT' | 'INDEX_STALE' | 'UNAVAILABLE' | 'REJECTED';
  readonly contextPackIdentity: null;
  readonly durationMs: number;
  readonly content: null;
};

const DEFAULT_CONTEXT_RUN_BUDGET: ContextRunBudgetSnapshot = {
  refreshLimit: 2,
  contextConfigRevision: 0,
  contextTimeoutMs: CONTEXT_HARD_TIMEOUT_MS_DEFAULT,
  contextMaxItems: CONTEXT_MAX_ITEMS_DEFAULT,
  contextMaxChars: CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT,
};

/**
 * One canonical RunCoordinationRecord is accepted before Context preparation.
 * TIMEOUT and other failures remain visible history without a Context Pack.
 * This module never stores prompt content or pretends to control an external Agent's internals.
 */
export class AgentRuntime {
  readonly participantName = 'AGENT_RUNTIME' as const;
  readonly feedback: AgentRunFeedback;
  readonly controls: AgentRunControls;
  private readonly inFlightRequests = new Map<string, Promise<TurnDelivery | TransientContextTimeout>>();
  private contextShadowObserver:
    | ((input: {
        readonly runId: string;
        readonly packIdentity: string;
        readonly policyCandidateId: string | null;
        readonly policyEvaluationId: string | null;
      }) => void)
    | null = null;
  private judgmentDeliveryObserver: ((exposureId: string) => void) | null = null;

  constructor(
    private readonly repository: AgentRuntimeRepository,
    private readonly context: ContextPort,
    private readonly contextRunBudget: number | (() => ContextRunBudgetSnapshot),
    private readonly initialContextEligibility: (input: EnsureNativeRunInput) => InitialContextEligibilitySnapshot,
    private readonly runIsDeleted: (runKey: string) => boolean = () => false,
    private readonly contextPolicy?: {
      readonly snapshot: (nowMs: number) => ContextPolicySnapshot | null;
      readonly resolve: (record: RunCoordinationRecord, nowMs: number) => (ContextSelectionPolicy & { readonly qaPayloadDigest: string }) | null;
    },
    private readonly modelSwitchRevision?: (() => number) | undefined,
  ) {
    this.feedback = new AgentRunFeedback(repository.runFeedback);
    this.controls = new AgentRunControls({
      end: (input) => this.withActiveRun(input.runId, 'RUN_NOT_FOUND', () => repository.runControls.end(input)),
      dismiss: (input) => this.withActiveRun(input.runId, 'RUN_NOT_FOUND', () => repository.runControls.dismiss(input)),
      recordStopResult: (runId, result) => this.withActiveRun(runId, false, () => repository.runControls.recordStopResult(runId, result)),
    });
  }

  attachContextShadowObserver(observer: NonNullable<AgentRuntime['contextShadowObserver']>): void {
    this.contextShadowObserver = observer;
  }

  attachJudgmentDeliveryObserver(observer: (exposureId: string) => void): void {
    this.judgmentDeliveryObserver = observer;
  }

  nativeTurnCoordinationId(input: Omit<Parameters<typeof nativeTurnCoordinationId>[0], 'restoreEpoch'>): string {
    return nativeTurnCoordinationId({ restoreEpoch: this.repository.currentRestoreEpoch(), ...input });
  }

  ensureNativeRun(input: EnsureNativeRunInput): { readonly record: RunCoordinationRecord; readonly changed: boolean } {
    return this.repository.transact(() =>
      this.repository.ensureRun(this.newRunRecord(input, randomUUID(), this.initialContextEligibility(input)), this.runIsDeleted),
    );
  }

  findExposure(exposureId: string): ContextDeliveryResult | null {
    return this.repository.findDeliveryByExposureId(exposureId);
  }

  exposureAuthorization(exposureId: string) {
    return this.repository.exposureAuthorization(exposureId);
  }

  findRun(runId: string): RunCoordinationRecord | null {
    return this.repository.findRunById(runId);
  }

  readExposure(record: RunCoordinationRecord, delivery: ContextDeliveryResult): TurnDelivery | TransientContextTimeout | null {
    if (delivery.runId !== record.runId) return null;
    try {
      return this.deliveryFromSettled(record, delivery);
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) return null;
      throw error;
    }
  }

  linkSourceFact(input: Parameters<AgentRuntimeRepository['linkSourceFact']>[0]): boolean {
    return this.repository.transact(() => {
      const runKey = nativeRunKey({ restoreEpoch: this.repository.currentRestoreEpoch(), ...input });
      return !this.runIsDeleted(runKey) && this.repository.linkSourceFact(input);
    });
  }

  observeRunBoundary(input: Parameters<AgentRuntimeRepository['observeRunBoundary']>[0]) {
    return this.repository.transact(() => {
      const runKey = nativeRunKey({ restoreEpoch: this.repository.currentRestoreEpoch(), ...input });
      return this.runIsDeleted(runKey) ? null : this.repository.observeRunBoundary(input);
    });
  }

  reportContextHandoff(input: Parameters<AgentRuntimeRepository['reportContextHandoff']>[0]) {
    const result = this.withActiveRun(input.runId, { outcome: 'RUN_NOT_FOUND' as const, handoff: null }, () => this.repository.reportContextHandoff(input));
    if ((result.outcome === 'RECORDED' || result.outcome === 'ALREADY_RECORDED') && result.handoff === 'REPORTED')
      this.judgmentDeliveryObserver?.(input.exposureId);
    return result;
  }

  /** Retiring a binding only removes observation; Run history stays owned by AR. */
  detachSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    activeNativeSessionIds: readonly string[];
  }): number {
    return this.repository.detachRunsForAgentSession(input);
  }

  detachAllSessions(): number {
    return this.repository.detachAllOpenRuns();
  }

  listRuns(input: Parameters<AgentRuntimeRepository['listRunsPage']>[0]): RunHistoryPage {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) throw new AgentRuntimeStateCorrupt();
    return this.repository.listRunsPage(input);
  }

  latestExposuresForRuns(runIds: readonly string[]): ReadonlyMap<string, ContextExposureRecord> {
    if (runIds.length > 100) throw new AgentRuntimeStateCorrupt();
    return this.repository.latestExposuresForRuns(runIds);
  }

  feedbackCountsForRuns(runIds: readonly string[]): ReadonlyMap<string, number> {
    if (runIds.length > 100) throw new AgentRuntimeStateCorrupt();
    return this.repository.feedbackCountsForRuns(runIds);
  }

  /** Original Source revision families for grouped Evolution cuts; no content crosses this port. */
  sourceFamiliesForRuns(runIds: readonly string[]): readonly { readonly runId: string; readonly sourceId: string }[] | null {
    if (runIds.length > 100) throw new AgentRuntimeStateCorrupt();
    return this.repository.sourceFamiliesForRuns(runIds);
  }

  sourceNativeSessionKeys(sourceId: string): readonly string[] | null {
    return this.repository.sourceNativeSessionKeys(sourceId);
  }

  inspectRun(runId: string, factLimit = 50): RunInspection | null {
    if (!Number.isSafeInteger(factLimit) || factLimit < 1 || factLimit > 100) throw new AgentRuntimeStateCorrupt();
    return this.repository.inspectRun(runId, factLimit);
  }

  listRunFacts(input: Parameters<AgentRuntimeRepository['listRunFactsPage']>[0]) {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) throw new AgentRuntimeStateCorrupt();
    return this.repository.listRunFactsPage(input);
  }

  deletionImpact(runId: string) {
    return this.repository.deletionImpact(runId);
  }

  applyAgentRunDeletion(operation: AgentRunDeletionOperation): boolean {
    return this.repository.deleteRunBatch(operation.runId, 500);
  }

  explanationSummary(record: RunCoordinationRecord, delivery: Pick<ContextDeliveryResult, 'contextPackIdentity'>): ContextExplanationSummary | null {
    return delivery.contextPackIdentity === null
      ? null
      : this.context.explanationSummary({
          runId: record.runId,
          nativeTurnId: record.nativeTurnId,
          packIdentity: delivery.contextPackIdentity,
        });
  }

  /**
   * Transaction A persists the Run and PREPARING Exposure before Context work;
   * transaction B atomically freezes the Pack and settles that Exposure.
   */
  async requestContextForRun(
    input: BeginTurnInput,
    commitDisposition: () => 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION',
  ): Promise<TurnDelivery | TransientContextTimeout> {
    const transactionA = this.repository.transact(() =>
      this.repository.beginInitialExposure(this.newRunRecord(input, randomUUID(), this.initialContextEligibility(input)), randomUUID(), this.runIsDeleted),
    );
    if (!transactionA.record.initialContextEligible) throw new AgentRuntimeInitialContextIneligible();
    if (transactionA.record.state !== 'OPEN') {
      throw new AgentRuntimeCommitRejected('REJECTED', transactionA.record.runId, transactionA.exposureId);
    }
    if (transactionA.settled !== null) return this.deliveryFromSettled(transactionA.record, transactionA.settled);
    const active = this.inFlightRequests.get(transactionA.requestId);
    if (active !== undefined) return active;
    if (!transactionA.createdExposure) {
      const interrupted = this.repository.settleExposure({
        runId: transactionA.record.runId,
        exposureId: transactionA.exposureId,
        outcome: 'UNAVAILABLE',
        detailCode: 'CORE_RESTARTED',
        contextPackIdentity: null,
        durationMs: 0,
      });
      return { record: transactionA.record, delivery: interrupted, content: null };
    }
    const delivery = this.deliverTurn(input, transactionA.record, transactionA.exposureId, commitDisposition);
    this.inFlightRequests.set(transactionA.requestId, delivery);
    try {
      return await delivery;
    } finally {
      if (this.inFlightRequests.get(transactionA.requestId) === delivery) {
        this.inFlightRequests.delete(transactionA.requestId);
      }
    }
  }

  async requestExplicitContext(
    input: ExplicitContextRequestInput,
    commitDisposition: () => 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION',
  ): Promise<TurnDelivery | TransientContextTimeout> {
    const transactionA = this.repository.transact(() => {
      const record = this.repository.findRunById(input.runId);
      if (record === null) throw new AgentRuntimeRunUnknown(input.runId);
      if (
        record.agentRegistrationId !== input.agentRegistrationId ||
        record.connectorInstallationId !== input.connectorInstallationId ||
        record.agentSessionGeneration !== input.agentSessionGeneration ||
        record.nativeSessionId !== input.nativeSessionId ||
        record.nativeTurnId !== input.nativeTurnId
      ) {
        throw new AgentRuntimeCommitRejected('STALE_AGENT_SESSION');
      }
      this.assertRunCommitAllowed(record, false);
      this.assertCommitAllowed(commitDisposition);
      return this.repository.beginExplicitExposure({
        runId: record.runId,
        exposureId: randomUUID(),
        requestId: input.requestId,
        baseExposureId: input.baseExposureId,
        requestFingerprint: explicitContextRequestFingerprint(input),
        contextPermissionGeneration: input.contextPermissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        agentSessionGeneration: input.agentSessionGeneration,
      });
    });
    if (transactionA.settled !== null) {
      const authorization = this.repository.exposureAuthorization(transactionA.exposureId);
      if (authorization === null) throw new AgentRuntimeStateCorrupt();
      if (authorization.agentSessionGeneration !== input.agentSessionGeneration) {
        throw new AgentRuntimeCommitRejected('STALE_AGENT_SESSION', transactionA.record.runId, transactionA.exposureId);
      }
      if (
        authorization.contextPermissionGeneration !== input.contextPermissionGeneration ||
        authorization.deletionGenerationObserved !== input.deletionGenerationObserved
      ) {
        throw new AgentRuntimeCommitRejected('REJECTED', transactionA.record.runId, transactionA.exposureId);
      }
      return this.deliveryFromSettled(transactionA.record, transactionA.settled);
    }
    const active = this.inFlightRequests.get(transactionA.requestId);
    if (active !== undefined) return active;
    if (!transactionA.createdExposure) {
      const interrupted = this.repository.settleExposure({
        runId: transactionA.record.runId,
        exposureId: transactionA.exposureId,
        outcome: 'UNAVAILABLE',
        detailCode: 'CORE_RESTARTED',
        contextPackIdentity: null,
        durationMs: 0,
      });
      return { record: transactionA.record, delivery: interrupted, content: null };
    }
    const delivery = this.deliverTurn(
      {
        turnId: transactionA.record.turnId,
        userId: input.userId,
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        agentSessionGeneration: input.agentSessionGeneration,
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId,
        contextPermissionGeneration: input.contextPermissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        taskText: input.queryText,
        currentCwd: input.currentCwd,
        signal: input.signal,
      },
      transactionA.record,
      transactionA.exposureId,
      commitDisposition,
    );
    this.inFlightRequests.set(transactionA.requestId, delivery);
    try {
      return await delivery;
    } finally {
      if (this.inFlightRequests.get(transactionA.requestId) === delivery) this.inFlightRequests.delete(transactionA.requestId);
    }
  }

  private async deliverTurn(
    input: BeginTurnInput,
    record: RunCoordinationRecord,
    exposureId: string,
    commitDisposition: () => 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION',
  ): Promise<TurnDelivery | TransientContextTimeout> {
    const startedAt = performance.now();
    const deadlineMs = startedAt + record.contextTimeoutMs;
    const contextPolicy = this.resolveContextPolicy(record);
    if (contextPolicy === null) {
      return this.settleNoPack(record, exposureId, this.noPackDelivery(startedAt, 'REJECTED').delivery, 'POLICY_CHANGED');
    }
    const build = await this.buildWithBudget(input, record, exposureId, startedAt, deadlineMs, contextPolicy);
    if ('timedOut' in build) return this.resolveTimeout(record, exposureId, startedAt);
    if (build.prepared === null) {
      return await this.commitNoPack(record, exposureId, build.delivery, commitDisposition, startedAt, deadlineMs);
    }
    try {
      return this.context.commit(
        build.prepared,
        (current) => {
          // Synchronous inside the Pack+Run transaction: session or deletion
          // changes cannot interleave after this check and before commit.
          this.assertRunCommitAllowed(record);
          this.assertCommitAllowed(commitDisposition);
          const delivery = this.repository.settleExposureInContextTransaction({
            runId: record.runId,
            exposureId,
            outcome: current.items.length === 0 && current.decisionSupport?.block == null ? 'EMPTY' : 'PREPARED',
            contextPackIdentity: current.packIdentity,
            durationMs: build.durationMs,
            includedRevisionRefs: [
              ...current.items,
              ...(current.decisionSupport?.block?.standards ?? []).map(({ cognitionId, revisionId }) => ({ cognitionId, revisionId })),
            ].map((item, ordinal) => ({
              cognitionId: item.cognitionId,
              cognitiveRevisionId: item.revisionId,
              ordinal,
            })),
          });
          this.contextShadowObserver?.({
            runId: record.runId,
            packIdentity: current.packIdentity,
            policyCandidateId: record.policyCandidateId,
            policyEvaluationId: record.policyEvaluationId,
          });
          return { record, delivery, content: current.renderedContent };
        },
        contextPolicy.qaPayloadDigest,
      );
    } catch (error) {
      if (error instanceof AgentRuntimeExposureSettlementLost) {
        const winner = this.repository.findDeliveryByExposureId(error.exposureId);
        if (winner === null) throw new AgentRuntimeStateCorrupt();
        return this.deliveryFromSettled(record, winner);
      }
      if (error instanceof ContextDeadlineExceeded) {
        return this.resolveTimeout(record, exposureId, startedAt);
      }
      if (error instanceof ContextIndexStale) {
        return await this.commitNoPack(record, exposureId, this.noPackDelivery(startedAt, 'INDEX_STALE').delivery, commitDisposition, startedAt, deadlineMs);
      }
      if (error instanceof ContextCommitRejected) {
        return this.settleNoPack(record, exposureId, this.noPackDelivery(startedAt, 'REJECTED').delivery, 'FINAL_RECHECK_REJECTED');
      }
      if (error instanceof AgentRuntimeCommitRejected) {
        return this.settleNoPack(record, exposureId, this.noPackDelivery(startedAt, 'REJECTED').delivery, error.outcome);
      }
      if (error instanceof AgentRuntimeRunDeleted) {
        throw new AgentRuntimeCommitRejected('REJECTED', record.runId, exposureId);
      }
      return this.settleNoPack(record, exposureId, this.noPackDelivery(startedAt, 'UNAVAILABLE').delivery, 'CONTEXT_COMMIT_FAILED');
    }
  }

  private async buildWithBudget(
    input: BeginTurnInput,
    record: RunCoordinationRecord,
    exposureId: string,
    startedAt: number,
    deadlineMs: number,
    contextPolicy: ContextSelectionPolicy & { readonly qaPayloadDigest?: string },
  ): Promise<
    | { readonly prepared: PreparedContextPack; readonly durationMs: number }
    | { readonly prepared: null; readonly delivery: NoPackDelivery }
    | { readonly timedOut: true }
  > {
    const { qaPayloadDigest, ...selectionPolicy } = contextPolicy;
    const request = {
      runId: record.runId,
      exposureId,
      userId: input.userId,
      agentRegistrationId: input.agentRegistrationId,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      currentCwd: input.currentCwd,
      connectorInstallationId: input.connectorInstallationId,
      agentSessionGeneration: input.agentSessionGeneration,
      taskText: input.taskText,
      contextPermissionGeneration: input.contextPermissionGeneration,
      deletionGenerationObserved: input.deletionGenerationObserved,
      maxItems: record.contextMaxItems,
      outputBudgetChars: record.contextMaxChars,
      ...selectionPolicy,
      ...(qaPayloadDigest === undefined ? {} : { policyPayloadDigest: qaPayloadDigest }),
      deadlineMs,
      signal: input.signal,
    };
    try {
      const prepared = await this.context.prepare(request);
      if (performance.now() >= deadlineMs) {
        throw new ContextDeadlineExceeded();
      }
      return {
        prepared,
        durationMs: Math.trunc(performance.now() - startedAt),
      };
    } catch (error) {
      this.context.releasePrepared?.(exposureId);
      if (error instanceof ContextDeadlineExceeded) {
        return { timedOut: true };
      }
      if (error instanceof ContextIndexStale) {
        return this.noPackDelivery(startedAt, 'INDEX_STALE');
      }
      if (error instanceof ContextSelectionRejected) {
        return this.noPackDelivery(startedAt, 'REJECTED');
      }
      if (error instanceof ContextSelectionUnavailable) {
        return this.noPackDelivery(startedAt, 'UNAVAILABLE');
      }
      return this.noPackDelivery(startedAt, 'UNAVAILABLE');
    }
  }

  private noPackDelivery(startedAt: number, outcome: NoPackDelivery['outcome']): { readonly prepared: null; readonly delivery: NoPackDelivery } {
    return {
      prepared: null,
      delivery: {
        outcome,
        contextPackIdentity: null,
        durationMs: Math.trunc(performance.now() - startedAt),
        content: null,
      },
    };
  }

  private async resolveTimeout(record: RunCoordinationRecord, exposureId: string, startedAt: number): Promise<TurnDelivery | TransientContextTimeout> {
    const existing = this.repository.findDeliveryByExposureId(exposureId);
    if (existing !== null) {
      return existing.outcome === 'TIMEOUT'
        ? { transient: true, outcome: 'TIMEOUT', durationMs: existing.durationMs, record, delivery: existing }
        : { record, delivery: existing, content: null };
    }
    const durationMs = Math.trunc(performance.now() - startedAt);
    const delivery = this.repository.settleExposure({
      runId: record.runId,
      exposureId,
      outcome: 'TIMEOUT',
      detailCode: 'CONTEXT_DEADLINE_EXCEEDED',
      contextPackIdentity: null,
      durationMs,
    });
    return { transient: true, outcome: 'TIMEOUT', durationMs, record, delivery };
  }

  private async commitNoPack(
    record: RunCoordinationRecord,
    exposureId: string,
    delivery: NoPackDelivery,
    commitDisposition: () => 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION',
    startedAt: number,
    deadlineMs: number,
  ): Promise<TurnDelivery | TransientContextTimeout> {
    try {
      if (performance.now() >= deadlineMs) throw new ContextDeadlineExceeded();
      this.assertRunCommitAllowed(record);
      this.assertCommitAllowed(commitDisposition);
      if (performance.now() >= deadlineMs) throw new ContextDeadlineExceeded();
      const receipt = this.repository.settleExposure({
        runId: record.runId,
        exposureId,
        outcome: delivery.outcome,
        detailCode: delivery.outcome,
        contextPackIdentity: null,
        durationMs: delivery.durationMs,
      });
      return { record, delivery: receipt, content: null };
    } catch (error) {
      if (error instanceof ContextDeadlineExceeded) return this.resolveTimeout(record, exposureId, startedAt);
      if (error instanceof AgentRuntimeCommitRejected) {
        return this.settleNoPack(record, exposureId, this.noPackDelivery(startedAt, 'REJECTED').delivery, error.outcome);
      }
      if (error instanceof AgentRuntimeRunDeleted) {
        throw new AgentRuntimeCommitRejected('REJECTED', record.runId, exposureId);
      }
      throw error;
    }
  }

  private settleNoPack(record: RunCoordinationRecord, exposureId: string, delivery: NoPackDelivery, detailCode: string): TurnDelivery {
    return {
      record,
      delivery: this.repository.settleExposure({
        runId: record.runId,
        exposureId,
        outcome: delivery.outcome,
        detailCode,
        contextPackIdentity: null,
        durationMs: delivery.durationMs,
      }),
      content: null,
    };
  }

  private deliveryFromSettled(record: RunCoordinationRecord, delivery: ContextDeliveryResult): TurnDelivery | TransientContextTimeout {
    if (delivery.outcome === 'TIMEOUT') {
      return { transient: true, outcome: 'TIMEOUT', durationMs: delivery.durationMs, record, delivery };
    }
    const content =
      delivery.contextPackIdentity === null
        ? null
        : (this.context.readFrozen({
            runId: record.runId,
            nativeTurnId: record.nativeTurnId,
            packIdentity: delivery.contextPackIdentity,
          })?.content ?? null);
    if ((delivery.outcome === 'PREPARED' || delivery.outcome === 'EMPTY') && content === null) {
      throw new AgentRuntimeCommitRejected('REJECTED', record.runId, delivery.exposureId);
    }
    return { record, delivery, content };
  }

  private assertCommitAllowed(commitDisposition: () => 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION'): void {
    const outcome = commitDisposition();
    if (outcome !== 'ALLOWED') throw new AgentRuntimeCommitRejected(outcome);
  }

  private assertRunCommitAllowed(record: RunCoordinationRecord, checkPolicy = true): void {
    const current = this.repository.findRunById(record.runId);
    if (current === null || this.runIsDeleted(record.runKey)) throw new AgentRuntimeRunDeleted();
    if (current.restoreEpoch !== this.repository.currentRestoreEpoch()) throw new AgentRuntimeCommitRejected('STALE_AGENT_SESSION');
    if (current.state !== 'OPEN') throw new AgentRuntimeCommitRejected('REJECTED');
    if (current.observability !== 'OBSERVABLE' || current.agentSessionGeneration !== record.agentSessionGeneration) {
      throw new AgentRuntimeCommitRejected('STALE_AGENT_SESSION');
    }
    if (checkPolicy && this.resolveContextPolicy(current) === null) throw new AgentRuntimeCommitRejected('POLICY_CHANGED');
  }

  private resolveContextPolicy(record: RunCoordinationRecord): (ContextSelectionPolicy & { readonly qaPayloadDigest?: string }) | null {
    if (this.modelSwitchRevision !== undefined && record.modelSwitchRevision !== this.modelSwitchRevision()) return null;
    if (
      record.policyCandidateId === null ||
      record.policyEvaluationId === null ||
      record.policyValidityGeneration === null ||
      record.policyPayloadDigest === null ||
      record.policyExpiresAtMs === null
    )
      return { weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 };
    if (record.policyExpiresAtMs <= Date.now()) return null;
    return this.contextPolicy?.resolve(record, Date.now()) ?? null;
  }

  private withActiveRun<T>(runId: string, missing: T, operation: () => T): T {
    return this.repository.transact(() => {
      const run = this.repository.findRunById(runId);
      return run === null || this.runIsDeleted(run.runKey) ? missing : operation();
    });
  }

  private newRunRecord(input: EnsureNativeRunInput, runId: string, initialContext: InitialContextEligibilitySnapshot): NewRunRecord {
    const budget =
      typeof this.contextRunBudget === 'number' ? { ...DEFAULT_CONTEXT_RUN_BUDGET, contextTimeoutMs: this.contextRunBudget } : this.contextRunBudget();
    return {
      runId,
      turnId: input.turnId,
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      agentSessionGeneration: input.agentSessionGeneration,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      initialContextEligible: initialContext.eligible,
      contextPermissionGeneration: initialContext.contextPermissionGeneration,
      deletionGenerationObserved: initialContext.deletionGenerationObserved,
      ...budget,
      policy: this.contextPolicy?.snapshot(Date.now()) ?? null,
      modelSwitchRevision: this.modelSwitchRevision?.() ?? 0,
      observability: 'OBSERVABLE',
      state: 'OPEN',
    };
  }

  requestRunStop(runId: string): RunStopResult {
    return this.controls.requestRunStop(runId);
  }
}
