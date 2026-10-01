import type { CapabilityRevision } from '../evolution/capability-revision.js';
import type { FrozenActionExecution } from './action-persistence-port.js';
import type { PureJsonExecutionResult } from './pure-computation.js';

export const TRAINING_COMPUTATION_BUDGET = Object.freeze({ maxComputeAttempts: 2, maxComputeTotalMs: 10_000 });

/** EV issues and verifies the permit; Action receives only its pinned training inputs and artifacts. */
export interface ActionTrainingPort {
  current(execution: FrozenActionExecution, acceptedStep?: boolean): CapabilityRevision | null;
  output(execution: FrozenActionExecution, nodeId: number): string | null;
  elapsedMs(executionId: string): number;
  record(input: {
    execution: FrozenActionExecution;
    nodeId: number;
    stepAttempt: number;
    inputDigest: string;
    result: PureJsonExecutionResult | { readonly status: 'INPUT_READY'; readonly outputJson: string };
  }): string;
  finish(execution: FrozenActionExecution, artifactRef: string): void;
  fail(execution: FrozenActionExecution, code: string): void;
}
