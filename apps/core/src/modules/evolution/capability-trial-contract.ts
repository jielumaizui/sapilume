import type { ActionMethodPort } from '../action/action-method-port.js';
import type { CapabilityArm, CapabilityProtocol } from './capability-evaluation-protocol.js';
import type { CapabilityRevision } from './capability-revision.js';
import type { EvolutionModelAttemptRepository } from './evolution-model-attempt-persistence-contract.js';

export interface CapabilityTrialBinding {
  readonly trialId: string;
  readonly evaluationId: string;
  readonly caseId: string;
  readonly arm: CapabilityArm;
  readonly restoreEpoch: number;
  readonly methodRevisionId: string | null;
  readonly temporaryMethodJson: string | null;
  readonly modelSnapshotJson: string;
  readonly inputKind: string;
  readonly inputJson: string | null;
  readonly inputRefsJson: string | null;
  readonly lineageRefsJson: string | null;
  readonly cutAtMs: number | null;
  readonly learningAttemptId: string;
  readonly validUntilMs: number;
  readonly runtimeDigest: string;
  readonly schemaVersion: number | null;
  readonly selectorVersion: string;
  readonly promptVersion: string;
  readonly referenceTime: number;
}

/** This Action read port contains no oracle, label, generator seed or other arm's method. */
export interface CapabilityTrialRepository extends EvolutionModelAttemptRepository {
  capabilitySchemaVersion(): number;
  transact<T>(operation: () => T): T;
  capabilityProtocol(evaluationId: string): CapabilityProtocol | null;
  capabilityModelBudget(evaluationId: string, timeoutMs: number): boolean;
  capabilityEvaluationCandidate(evaluationId: string): { candidateId: string; learningAttemptId: string; userId: string; problemId: string } | null;
  reserveCapabilityTrial(input: { evaluationId: string; caseId: string; arm: CapabilityArm; repeatIndex: number; executionId: string }): {
    trialId: string;
    permitId: string;
    executionId: string | null;
    methodRevisionId: string | null;
    purpose: 'TRAIN' | 'EVALUATE';
  };
  bindCapabilityTrial(trialId: string, executionId: string): void;
  capabilityTrialBinding(permitId: string, executionId: string, userId: string): CapabilityTrialBinding | null;
  capabilityTrialMethod(revisionId: string): CapabilityRevision | null;
  capabilityTrialOutput(executionId: string, nodeId: number): string | null;
  recordCapabilityTrialArtifact(trialId: string, input: Parameters<ActionMethodPort['record']>[0]): string;
  finishCapabilityTrial(executionId: string, artifactRef: string): void;
  saveTemporaryCapabilityMethod(executionId: string, revision: CapabilityRevision): void;
  nextCapabilityModelOrdinal(executionId: string): number;
  failCapabilityTrial(executionId: string, code: string): void;
}
