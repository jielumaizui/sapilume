import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { CapabilityRevision } from '../evolution/capability-revision.js';
import type { FrozenActionExecution } from './action-persistence-port.js';
import type { ActionMethodPort } from './action-method-port.js';
import { readActionEvidence } from './action-evidence.js';

/** Ordinary TASK results use Action's step storage and SE's final Source. */
export class ActionTaskMethods implements ActionMethodPort {
  constructor(
    private readonly dependencies: {
      readonly current: (execution: FrozenActionExecution, acceptedStep?: boolean) => CapabilityRevision | null;
      readonly sourceEvidence: SourceEvidence;
      readonly store: {
        computationOutput(executionId: string, nodeId: number): string | null;
        computationElapsedMs(executionId: string): number;
        recordComputation(input: Parameters<ActionMethodPort['record']>[0]): string;
        clearComputationOutputs(executionId: string): void;
      };
    },
  ) {}

  current(execution: FrozenActionExecution, acceptedStep = false) {
    return this.dependencies.current(execution, acceptedStep);
  }
  input(execution: FrozenActionExecution) {
    const json = canonicalJsonScj1({ evidence: readActionEvidence(this.dependencies.sourceEvidence, execution) });
    if (Buffer.byteLength(json) > 1024 * 1024) throw new Error('ACTION_METHOD_INPUT_INVALID');
    return json;
  }
  inputReference(execution: FrozenActionExecution) {
    return canonicalJsonScj1({ inputCutDigest: execution.inputCutDigest });
  }
  referenceTime(execution: FrozenActionExecution) {
    return execution.createdAtMs;
  }
  evidenceCount(execution: FrozenActionExecution) {
    return execution.currentRefs.length;
  }
  output(execution: FrozenActionExecution, nodeId: number) {
    return this.dependencies.store.computationOutput(execution.executionId, nodeId);
  }
  elapsedMs(executionId: string) {
    return this.dependencies.store.computationElapsedMs(executionId);
  }
  record(input: Parameters<ActionMethodPort['record']>[0]) {
    return this.dependencies.store.recordComputation(input);
  }
  finish(execution: FrozenActionExecution) {
    this.dependencies.store.clearComputationOutputs(execution.executionId);
  }
  fail(execution: FrozenActionExecution) {
    this.dependencies.store.clearComputationOutputs(execution.executionId);
  }
}
