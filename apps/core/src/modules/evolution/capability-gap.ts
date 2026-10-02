import { z } from 'zod';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';

export const CapabilityGapCauseSchema = z.enum(['KNOWLEDGE', 'OBSERVATION', 'TOOL', 'METHOD', 'UNCERTAIN']);
export const CapabilityGapSchema = z
  .object({
    gapId: z.string().uuid(),
    programmeId: z.string().min(1),
    userId: z.string().min(1),
    problemClass: z.literal('CHANGE_EXPLANATION_V1'),
    revision: z.number().int().positive(),
    generation: z.number().int().positive(),
    candidateCount: z.number().int().min(0).max(3),
    state: z.enum(['DIAGNOSING', 'READY', 'BLOCKED', 'EXHAUSTED', 'INVALIDATED']),
    trigger: z.enum(['USER_REQUEST', 'EPISODE_FACTS']),
    problemIds: z.array(z.string().uuid()).min(1).max(30),
    episodes: z
      .array(
        z
          .object({
            episodeId: z.string().uuid(),
            problemId: z.string().uuid(),
            executionId: z.string().uuid().nullable(),
            problemRevision: z.number().int().positive(),
            executionRevision: z.number().int().positive().nullable(),
            episodeRevision: z.number().int().positive(),
            independenceGroup: z.string().min(1).max(128),
            outcome: z.enum(['SATISFIED', 'UNSATISFIED', 'UNKNOWN']),
            independenceKeys: z.array(z.string().min(1).max(128)).min(1).max(64),
            insufficiency: z.string().min(1).max(128).nullable(),
            evidenceRefs: z.array(ProblemSourceRefSchema).max(24),
          })
          .strict(),
      )
      .max(30),
    causes: z
      .array(
        z
          .object({
            kind: CapabilityGapCauseSchema,
            reasonCode: z.string().min(1).max(128),
            evidenceRefs: z.array(ProblemSourceRefSchema).max(20),
          })
          .strict(),
      )
      .min(1)
      .max(5),
    goalEvidenceRefs: z.array(ProblemSourceRefSchema).min(1).max(30),
    currentMethodRevisionIds: z.array(z.string().min(1).max(128)).max(12),
    existingEvidenceGapId: z.string().min(1).max(128).nullable(),
    improvementCriterion: z.literal('CHANGE_ANALYSIS_ORACLE_V1'),
    priority: z
      .object({
        goalLinked: z.boolean(),
        impact: z.enum(['UNKNOWN', 'LOW', 'HIGH']),
        verifiable: z.boolean(),
        independentGroups: z.number().int().nonnegative(),
      })
      .strict(),
    nextStep: z.enum(['VERIFY_PERMISSION', 'REQUEST_EVIDENCE', 'USE_CURRENT_METHOD', 'BUILD_METHOD', 'HOLD']),
    stopCondition: z.literal('THREE_CANDIDATES_OR_NO_INDEPENDENT_BENEFIT'),
    factCutAtMs: z.number().int().nonnegative(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type CapabilityGap = z.infer<typeof CapabilityGapSchema>;
