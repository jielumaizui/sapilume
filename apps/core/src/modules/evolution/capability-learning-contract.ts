import { z } from 'zod';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { ActionMethodPort } from '../action/action-method-port.js';
import type { FrozenInputCut } from '../action/action-persistence-port.js';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';
import { CAPABILITY_BUILD_PROMPT_VERSION, type CapabilityBuildModelPort } from './capability-build-model.js';
import type { CapabilityRevision } from './capability-revision.js';
import type { EvolutionModelAttemptRepository } from './evolution-model-attempt-persistence-contract.js';

export const CapabilityLearningCommandSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    evaluationWindowDays: z.number().int().min(1).max(90).default(30),
    target: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('USER_REQUEST'), problemId: z.string().uuid(), goalEvidenceRefs: z.array(ProblemSourceRefSchema).min(1).max(20) }).strict(),
      z.object({ kind: z.literal('GAP_REF'), gapId: z.string().uuid(), expectedRevision: z.number().int().positive() }).strict(),
    ]),
  })
  .strict();
export type CapabilityLearningCommand = z.infer<typeof CapabilityLearningCommandSchema>;
export const CapabilityBuildSnapshotSchema = z
  .object({
    profileId: z.string().min(1).max(128),
    profileGeneration: z.number().int().positive(),
    destinationFingerprint: z.string().min(1).max(256),
    capabilityFingerprint: z.string().min(1).max(256),
    modelId: z.string().min(1).max(256),
    promptVersion: z.literal(CAPABILITY_BUILD_PROMPT_VERSION),
  })
  .strict();
export type CapabilityBuildSnapshot = z.infer<typeof CapabilityBuildSnapshotSchema>;
export interface CapabilityBuildAccess {
  readonly adapter: CapabilityBuildModelPort;
  readonly snapshot: CapabilityBuildSnapshot;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly inputPermissions: readonly import('../data-lifecycle/model-input-permission.js').ModelInputPermission[];
  readonly timeoutMs: number;
  readonly isCurrent: () => boolean;
}
export type LearningState = 'BUILDING' | 'TRAINING' | 'PREVIEW_READY' | 'REJECTED' | 'FAILED' | 'INVALIDATED' | 'CANCELLED' | 'INTERRUPTED_UNKNOWN';
export interface LearningAttempt {
  readonly learningAttemptId: string;
  readonly rootLearningAttemptId: string;
  readonly authorizationOperationId: string;
  readonly retryOfLearningAttemptId: string | null;
  readonly gapGeneration: number;
  readonly programmeId: string;
  readonly gapId: string | null;
  readonly evaluationId: string | null;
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
  readonly productChanges: {
    publish(attempt: LearningAttempt, proposal: import('./product-change-proposal.js').ProductChangeProposal): void;
    read(attempt: LearningAttempt): import('./product-change-proposal.js').ProductChangeView | null;
    link(attempt: LearningAttempt, input: import('./product-change-proposal.js').ProductChangeContinuation, refs: FrozenInputCut['refs']): void;
  };
  readonly modelAttempts: EvolutionModelAttemptRepository;
  transact<T>(work: () => T): T;
  restoreEpoch(): number;
  programme(userId: string): string;
  hasActiveLearning(userId: string): boolean;
  findRequest(userId: string, callerKey: string, requestId: string): LearningAttempt | null;
  find(learningAttemptId: string): LearningAttempt | null;
  findLatest(learningAttemptId: string): LearningAttempt | null;
  findForEvaluation(evaluationId: string): LearningAttempt | null;
  storedRevision(candidateId: string | null): CapabilityRevision | null;
  buildUsageKnown(learningAttemptId: string): boolean;
  accept(input: Omit<LearningAttempt, 'state' | 'revision' | 'candidateId' | 'executionId' | 'reasonCode' | 'explanation' | 'updatedAtMs'>): LearningAttempt;
  protocolCurrent(evaluationId: string | null, nowMs: number): boolean;
  protocolCapabilityId(evaluationId: string | null): string | null;
  protocolProblemClass(evaluationId: string | null): string | null;
  protocolModelBudget(evaluationId: string | null, timeoutMs: number): boolean;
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
  recordArtifact(input: Parameters<ActionMethodPort['record']>[0]): string;
  finishTraining(executionId: string): void;
  failTraining(executionId: string, code: string): void;
  cancel(
    learningAttemptId: string,
    userId: string,
    expectedRevision: number,
  ): { readonly attempt: LearningAttempt; readonly executionIds: readonly string[] } | null;
  applySourceDeletion(operation: { readonly sourceId: string }): { readonly done: boolean; readonly executionIds: readonly string[] };
  preview(learningAttemptId: string): { readonly revision: CapabilityRevision; readonly outputJson: string } | null;
}
