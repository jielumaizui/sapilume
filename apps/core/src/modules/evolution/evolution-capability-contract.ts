import { z } from 'zod';
import type { AutonomyPolicy } from '../user-control/autonomy-policy.js';
import type { CapabilityUseChoices } from '../user-control/capability-use-choice.js';
import type { CapabilityProtocol } from './capability-evaluation-protocol.js';
import type { CapabilityBuildSnapshot } from './capability-learning-contract.js';
import type { CapabilityRevision } from './capability-revision.js';

export const CapabilityActivationCommandSchema = z
  .object({
    commandId: z.string().min(1).max(128),
    evaluationId: z.string().uuid(),
    expectedSlotRevision: z.number().int().nonnegative(),
    expectedUcChoiceRevision: z.number().int().nonnegative(),
  })
  .strict();
export type CapabilityActivationCommand = z.infer<typeof CapabilityActivationCommandSchema>;
export interface CapabilityActivationSubject {
  readonly programmeId: string;
  readonly revision: CapabilityRevision;
  readonly digest: string;
  readonly protocol: CapabilityProtocol;
  readonly evaluationRevision: number;
}
export const CapabilityActivationViewSchema = z
  .object({
    candidateId: z.string().uuid(),
    capabilityId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    title: z.string().max(160),
    problemClass: z.string().max(240),
    applicability: z.object({ requiredInputs: z.array(z.string()), conditions: z.array(z.string()), exclusions: z.array(z.string()) }).strict(),
    slotRevision: z.number().int().nonnegative(),
    ucChoiceRevision: z.number().int().nonnegative(),
    active: z.boolean(),
    usable: z.boolean(),
    canActivate: z.boolean(),
    validUntilMs: z.number().int().positive(),
  })
  .strict();
export interface EvolutionCapabilityRepository {
  learningMethodActivationSubject(
    userId: string,
    evaluationId: string,
  ): {
    programmeId: string;
    revision: Extract<CapabilityRevision, { role: 'LEARNING_METHOD' }>;
    digest: string;
    protocol: import('./learning-method-protocol.js').LearningMethodProtocol;
    evaluationRevision: number;
  } | null;
  capabilityEvaluationForRevision(userId: string, revisionId: string): string | null;
  capabilityUsePermission(
    authorizationId: string,
    candidateId: string,
    evaluationId: string,
    digest: string,
  ): { permissionId: string; permissionGeneration: number } | null;
  capabilitySourceRefs(revisionId: string): readonly import('../cognition/problem-thread.js').ProblemSourceRef[];
  activeCapabilityLibrary(userId: string): CapabilityProtocol['initialLibrary'];

  listCapabilityEvaluations(
    userId: string,
    after: { createdAtMs: number; evaluationId: string } | null,
    limit: number,
    activeOnly: boolean,
  ): readonly { evaluationId: string; createdAtMs: number }[];

  capabilityIdentityForClass(programmeId: string, problemClass: string): string | null;
  capabilityActivationSubject(userId: string, evaluationId: string): CapabilityActivationSubject | null;
  capabilityEpisodeDependenciesCurrent(evaluationId: string): boolean;
  capabilitySlotRevision(programmeId: string, capabilityId: string): number;
}
export interface CapabilityPolicyContext {
  readonly choices: CapabilityUseChoices;
  readonly autonomy: AutonomyPolicy;
  readonly runtimeDigest: () => string;
  readonly schemaVersion: () => number;
  readonly modelSnapshot: () => CapabilityBuildSnapshot | null;
}
