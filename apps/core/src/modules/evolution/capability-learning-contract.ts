import { z } from 'zod';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';
import type { FrozenInputCut } from '../action/action-persistence-port.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { EvolutionModelAttemptRepository } from './evolution-model-attempt-persistence-contract.js';
import type { CapabilityRevision } from './capability-revision.js';
import type { CapabilityBuildModelPort } from './capability-build-model.js';
import type { ActionTrainingPort } from '../action/action-training-port.js';

export const CapabilityLearningCommandSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    target: z
      .object({ kind: z.literal('USER_REQUEST'), problemId: z.string().uuid(), goalEvidenceRefs: z.array(ProblemSourceRefSchema).min(1).max(20) })
      .strict(),
  })
  .strict();
export type CapabilityLearningCommand = z.infer<typeof CapabilityLearningCommandSchema>;
export interface CapabilityBuildSnapshot {
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
  readonly modelId: string;
  readonly promptVersion: 'CAPABILITY_BUILD_V1';
}
export interface CapabilityBuildAccess {
  readonly adapter: CapabilityBuildModelPort;
  readonly snapshot: CapabilityBuildSnapshot;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly timeoutMs: number;
  readonly isCurrent: () => boolean;
}
export type LearningState = 'BUILDING' | 'TRAINING' | 'PREVIEW_READY' | 'REJECTED' | 'FAILED' | 'INVALIDATED' | 'CANCELLED' | 'INTERRUPTED_UNKNOWN';
export interface LearningAttempt {
  readonly learningAttemptId: string;
  readonly programmeId: string;
  readonly userId: string;
  readonly problemId: string;
  readonly callerKey: string;
  readonly requestId: string;
  readonly payloadDigest: string;
  readonly lineageRefs: FrozenInputCut['refs'];
  readonly inputCut: FrozenInputCut;
  readonly inputCutDigest: string;
  readonly modelSnapshot: CapabilityBuildSnapshot;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly state: LearningState;
  readonly revision: number;
  readonly candidateId: string | null;
  readonly executionId: string | null;
  readonly reasonCode: string | null;
  readonly explanation: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
export interface LearningPermit {
  readonly permitId: string;
  readonly executionId: string;
  readonly capabilityRevisionId: string;
  readonly inputCutDigest: string;
  readonly restoreEpoch: number;
  readonly learningAttempt: LearningAttempt;
  readonly revision: CapabilityRevision | null;
  readonly digest: string;
}
export interface CapabilityLearningRepository {
  readonly modelAttempts: EvolutionModelAttemptRepository;
  transact<T>(work: () => T): T;
  restoreEpoch(): number;
  programme(userId: string): string;
  findRequest(userId: string, callerKey: string, requestId: string): LearningAttempt | null;
  find(learningAttemptId: string): LearningAttempt | null;
  accept(input: Omit<LearningAttempt, 'state' | 'revision' | 'candidateId' | 'executionId' | 'reasonCode' | 'explanation' | 'updatedAtMs'>): LearningAttempt;
  nextBuildOrdinal(workId: string): number;
  recoverExpired(nowMs: number): number;
  reclaimExpiredHistory(nowMs: number): number;
  claim(nowMs: number): OwnerWorkClaim | null;
  renew(claim: OwnerWorkClaim, untilMs: number): boolean;
  forClaim(claim: OwnerWorkClaim): LearningAttempt | null;
  settleBuild(claim: OwnerWorkClaim, state: 'REJECTED' | 'FAILED', code: string, explanation: string | null): void;
  failClaim(claim: OwnerWorkClaim, code: string): void;
  publishRevision(claim: OwnerWorkClaim, revision: CapabilityRevision): void;
  issueTraining(input: {
    learningAttempt: LearningAttempt;
    revision: CapabilityRevision;
    executionId: string;
    permitId: string;
    permissionId: string;
    permissionGeneration: number;
  }): void;
  permit(permitId: string): LearningPermit | null;
  artifactOutput(executionId: string, nodeId: number): string | null;
  computationElapsedMs(executionId: string): number;
  recordArtifact(input: Parameters<ActionTrainingPort['record']>[0]): string;
  finishTraining(executionId: string): void;
  failTraining(executionId: string, code: string): void;
  cancel(learningAttemptId: string, userId: string, expectedRevision: number): LearningAttempt | null;
  applySourceDeletion(operation: { readonly sourceId: string }): { readonly done: boolean; readonly executionIds: readonly string[] };
  preview(learningAttemptId: string): { readonly revision: CapabilityRevision; readonly outputJson: string } | null;
}
