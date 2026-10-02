import type { CapabilityRevision } from '../evolution/capability-revision.js';
import type { FrozenActionExecution } from './action-persistence-port.js';
import type { PureJsonExecutionResult } from './pure-computation.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';

export interface LearnerNodeInput {
  readonly claim: OwnerWorkClaim;
  readonly execution: FrozenActionExecution;
  readonly nodeId: number;
  readonly inputJson: string;
  readonly signal: AbortSignal;
}
export interface LearnerExecutionPort {
  infer(input: LearnerNodeInput): Promise<string>;
  submitCandidate(input: LearnerNodeInput): string;
  runTrainingTrial(input: LearnerNodeInput): string | null;
}

export const TEMPORARY_METHOD_VERSION = 'CAPABILITY_TEMPORARY_METHOD_V1';
export const CAPABILITY_COMPUTATION_BUDGET = Object.freeze({ maxComputeAttempts: 2, maxComputeTotalMs: 10_000 });

/** The method owner supplies a pinned input and artifacts; Action executes the same finite workflow. */
export interface ActionMethodPort {
  readonly learner?: LearnerExecutionPort;
  current(execution: FrozenActionExecution, acceptedStep?: boolean): CapabilityRevision | null;
  input(execution: FrozenActionExecution): string;
  inputReference(execution: FrozenActionExecution): string;
  referenceTime(execution: FrozenActionExecution): number;
  evidenceCount(execution: FrozenActionExecution): number;
  output(execution: FrozenActionExecution, nodeId: number): string | null;
  record(input: {
    execution: FrozenActionExecution;
    nodeId: number;
    stepAttempt: number;
    inputDigest: string;
    acceptedStep?: true;
    result: PureJsonExecutionResult | { readonly status: 'INPUT_READY'; readonly outputJson: string };
  }): string;
  finish(execution: FrozenActionExecution, artifactRef: string): void;
  fail(execution: FrozenActionExecution, code: string): void;
}
