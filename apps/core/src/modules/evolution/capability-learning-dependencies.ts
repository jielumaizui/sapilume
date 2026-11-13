import type { ProblemSourceRef, ProblemThread } from '../cognition/problem-thread.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { AutonomyPolicy } from '../user-control/autonomy-policy.js';
import type { CapabilityBuildAccess, CapabilityBuildSnapshot } from './capability-build-model.js';
import type { CapabilityEvaluation } from './capability-evaluation.js';
import type { CapabilityLearningRepository } from './capability-learning-contract.js';
import type { LearningMethodRef } from './learning-method-contract.js';
import type { LearningMethodEvaluation } from './learning-method-evaluation.js';

export interface CapabilityLearningDependencies {
  readonly repository: CapabilityLearningRepository;
  readonly evaluation: CapabilityEvaluation;
  readonly learningMethods: LearningMethodEvaluation;
  readonly currentMethod: () => LearningMethodRef;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly userId: () => string;
  readonly cancelExecution: (executionId: string) => void;
  readonly learningEnabled: () => boolean;
  readonly autonomy: AutonomyPolicy;
  readonly findProblem: (id: string, userId: string) => ProblemThread | null;
  readonly problemRefs: (id: string) => readonly (ProblemSourceRef & { readonly sourceGeneration: number })[];
  readonly modelSnapshot: () => CapabilityBuildSnapshot | null;
  readonly resolveModel: (snapshot: CapabilityBuildSnapshot, sourceIds: readonly string[]) => Promise<CapabilityBuildAccess>;
  readonly modelSourcesAllowed: (snapshot: CapabilityBuildSnapshot, sourceIds: readonly string[]) => boolean;
}
