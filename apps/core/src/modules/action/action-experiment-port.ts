import type { ActionMethodPort } from './action-method-port.js';
import type { FrozenActionExecution } from './action-persistence-port.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { ActionModelAccess, ProblemAnalysisRequest, ProblemAnalysisResult } from './problem-analysis-model.js';
import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';

/** EV owns the experiment's protected input, oracle and physical model attempt. */
export interface ActionExperimentPort extends ActionMethodPort {
  prepareModel(claim: OwnerWorkClaim, execution: FrozenActionExecution): boolean;
  buildTemporary(claim: OwnerWorkClaim, execution: FrozenActionExecution, signal: AbortSignal): Promise<void>;
  omitComputation(execution: FrozenActionExecution, nodeId: number): boolean;
  isCurrent(execution: FrozenActionExecution, acceptedStep?: boolean): boolean;
  baselineRequest(execution: FrozenActionExecution): Omit<ProblemAnalysisRequest, 'promptVersion'>;
  modelSourceIds(execution: FrozenActionExecution): readonly string[];
  modelOptions(
    claim: OwnerWorkClaim,
    execution: FrozenActionExecution,
    access: ActionModelAccess,
    signal: AbortSignal,
    inputDigest: string,
  ): CognitionModelCallOptions;
  commitModel(claim: OwnerWorkClaim, execution: FrozenActionExecution, result: ProblemAnalysisResult): void;
  modelResult(execution: FrozenActionExecution, nodeId: 3 | 5): ProblemAnalysisResult | null;
}
