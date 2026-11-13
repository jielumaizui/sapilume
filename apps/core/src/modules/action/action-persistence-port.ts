import type { OwnerWorkClaim, OwnerWorkLane } from '../../support/durable-work/owner-work-contract.js';
import type { ProblemSourceRef, ProblemThread } from '../cognition/problem-thread.js';
import type { ActionExecution } from './action-execution-contract.js';
import type {
  ApplicabilityGuardCheck,
  ApplicabilityGuardScope,
  ComputationReservation,
  ComputationReservationPhase,
  GuardSettlement,
} from './applicability-guard-receipt.js';
import type { ActionModelSnapshot, ProblemAnalysisResult } from './problem-analysis-model.js';

export interface FrozenInputCut {
  readonly nativeRequest?: { readonly callerKey: string; readonly requestId: string };
  readonly capabilityLineage?: readonly ProblemSourceRef[];
  readonly capabilityUse?: {
    readonly evaluationId: string;
    readonly authorizationId: string;
    readonly permissionId: string;
    readonly permissionGeneration: number;
  };
  readonly problemId: string;
  readonly problemRevision: number;
  readonly refs: readonly (ProblemSourceRef & { readonly sourceGeneration: number })[];
  readonly deletionGeneration: number;
  readonly restoreEpoch: number;
}
export interface FrozenActionExecution extends ActionExecution {
  readonly nativeRequest?: NonNullable<FrozenInputCut['nativeRequest']>;
  readonly purpose: 'TASK' | 'TRAIN' | 'EVALUATE';
  readonly methodKind: 'BUILTIN_BASELINE' | 'LEARNED' | 'TEMPORARY';
  readonly capabilityRevisionId: string | null;
  readonly trainingPermitId: string | null;
  readonly experimentPermitId: string | null;
  readonly initialCut: FrozenInputCut;
  readonly currentRefs: FrozenInputCut['refs'];
  readonly inputCutDigest: string;
  readonly currentCutDigest: string;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly restoreEpoch: number;
  readonly deletionGeneration: number;
  readonly methodVersion: string;
  readonly methodDigest: string;
  readonly graphJson: string;
  readonly budgetJson: string;
  readonly modelSnapshot: ActionModelSnapshot | null;
  readonly claimToken: string | null;
}

export interface ActionWorkStore {
  frozen(executionId: string): FrozenActionExecution | null;
  recoverExpired(nowMs: number): number;
  hasExpiredClaims(nowMs: number): boolean;
  markMethodBody(claim: OwnerWorkClaim): void;
  deferGuard(claim: OwnerWorkClaim, nowMs: number): void;
  hasPendingGuard(executionId: string): boolean;
  guardEntryCut(execution: FrozenActionExecution, offset: number): { digest: string; refCount: number } | null;
  claimDue(lane: OwnerWorkLane, nowMs: number, limit: number, leaseMs: number): readonly OwnerWorkClaim[];
  renew(claim: OwnerWorkClaim, leaseUntilMs: number): boolean;
  owns(claim: OwnerWorkClaim): boolean;
  sentForClaim(claim: OwnerWorkClaim): boolean;
  parkModel(claim: OwnerWorkClaim, reasonCode: string, nowMs: number): void;
  guardState(
    executionId: string,
    nodeId: number,
    attemptNo: number,
    check: ApplicabilityGuardCheck,
  ): { generation: number; pending: boolean; scope: ApplicabilityGuardScope | null };
  recoverGuardComputation(executionId: string, nowMs: number): void;
  reserveComputation(
    claim: OwnerWorkClaim,
    nodeId: number,
    attemptNo: number,
    maxMs: number,
    nowMs: number,
    phase: ComputationReservationPhase,
  ): { status: 'RESERVED' | 'ALREADY_RESERVED'; reservation: ComputationReservation };
  settleComputation(
    claim: OwnerWorkClaim,
    nodeId: number,
    attemptNo: number,
    elapsedMs: number | null,
    phase: { readonly phase: 'BODY' } | GuardSettlement,
  ): void;
  computationElapsedMs(executionId: string): number;
  settleTerminal(claim: OwnerWorkClaim, state: 'FAILED' | 'INVALIDATED' | 'INTERRUPTED_UNKNOWN', code: string): void;
  advance(claim: OwnerWorkClaim, next: number, resultRef: string | null): void;
  modelResult(executionId: string, nodeId: number): ProblemAnalysisResult | null;
  stepRef(executionId: string, nodeId: number): string | null;
  committedMethodStep(executionId: string, nodeId: number): CommittedMethodStep | null;
  waitForObservation(claim: OwnerWorkClaim, requestRef: string, next?: number): void;
  enterDependency(claim: OwnerWorkClaim, next: number): void;
  observationAnswered(executionId: string, nodeId: number): boolean;
  commitTaskInference(claim: OwnerWorkClaim, attemptId: string, outputJson: string): void;
  succeed(claim: OwnerWorkClaim, output: ProblemSourceRef): void;
  succeedExperimental(claim: OwnerWorkClaim, artifactRef: string): void;
  retryPureComputation(claim: OwnerWorkClaim, failureCode: string, artifactRef: string): void;
  stepAttempt(claim: OwnerWorkClaim): number;
  reserveModel(
    claim: OwnerWorkClaim,
    input: { nodeId: number; inputDigest: string; profileId: string; profileGeneration: number; permissionId: string; permissionGeneration: number },
  ): string;
  sent(claim: OwnerWorkClaim, attemptId: string): void;
  recordUsage(attemptId: string, usage: unknown): void;
  commitModel(claim: OwnerWorkClaim, attemptId: string, result: ProblemAnalysisResult): void;
}

export interface CommittedMethodStep {
  readonly ref: string | null;
  readonly attemptNo: number;
  readonly inputDigest: string | null;
  readonly computeElapsedMs: number | null;
  readonly inferenceCommitted: boolean;
}

export interface ProblemExecutionPort {
  find(problemId: string, userId: string): ProblemThread | null;
  requestObservation(input: { problemId: string; executionId: string; requestRef: string; sourceRevisionId: string; nowMs: number }): void;
  commitEpisodeResult(input: { problemId: string; executionId: string; inputCutDigest: string; outputSourceRevisionId: string; nowMs: number }): string;
}
