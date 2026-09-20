import { z } from 'zod';
import { ApplicabilityProfileSchema, TemporalValiditySchema, type TemporalValidity } from './cognition-domain-contract.js';
import { SourceKindSchema } from '../source-evidence/source-kind-contract.js';

export const JUDGMENT_STANDARD_SEMANTIC_FORM = 'JUDGMENT_STANDARD_V1' as const;
export const JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX = 'p5-portable-judgment-standard:' as const;

const BoundedTextSchema = z.string().trim().min(1).max(512);
const CueSchema = z.string().trim().min(1).max(128);

function uniqueValues(values: readonly string[], context: z.RefinementCtx): void {
  if (new Set(values).size !== values.length) {
    context.addIssue({ code: 'custom', message: 'values must be unique' });
  }
}

const UniqueCueListSchema = z.array(CueSchema).max(8).superRefine(uniqueValues);

const JudgmentMoveKindSchema = z.enum(['CHECK', 'COMPARE', 'SEEK_COUNTEREVIDENCE', 'REQUIRE_CONDITION', 'ABSTAIN', 'ESCALATE']);

const JudgmentMoveMaterialitySchema = z.enum(['REQUIRED', 'OPTIONAL']);

const JudgmentEvidenceRoleSchema = z.enum(['SUPPORT', 'CHALLENGE', 'MISSING_CONDITION']);

const JudgmentTriggerSchema = z
  .object({
    decisionDomain: z.string().trim().min(1).max(128),
    situationSummary: BoundedTextSchema,
    requiredCues: UniqueCueListSchema.min(1),
    excludedCues: UniqueCueListSchema,
  })
  .strict();

const JudgmentMoveSchema = z
  .object({
    kind: JudgmentMoveKindSchema,
    prompt: BoundedTextSchema,
    materiality: JudgmentMoveMaterialitySchema,
  })
  .strict();

const JudgmentEvidenceRequirementSchema = z
  .object({
    role: JudgmentEvidenceRoleSchema,
    description: BoundedTextSchema,
    acceptableSourceKindIds: z.array(SourceKindSchema).min(1).max(8).superRefine(uniqueValues),
    minIndependentGroups: z.number().int().min(1).max(5),
    requiresObjectiveObservation: z.boolean(),
  })
  .strict();

export const JudgmentStandardPayloadV1Schema = z
  .object({
    trigger: JudgmentTriggerSchema,
    judgmentMoves: z.array(JudgmentMoveSchema).min(1).max(8),
    evidenceRequirements: z.array(JudgmentEvidenceRequirementSchema).min(1).max(8),
    applicability: ApplicabilityProfileSchema,
    recommendedObservation: z.string().trim().min(1).max(512).nullable(),
  })
  .strict();
export type JudgmentStandardPayloadV1 = z.infer<typeof JudgmentStandardPayloadV1Schema>;

type JudgmentStandardEligibility = 'ELIGIBLE' | 'INELIGIBLE';
type JudgmentStandardBaseMaturity = 'TENTATIVE' | 'ESTABLISHED';
export type JudgmentStandardProjectionReason =
  | 'DIRECT_USER_NORM'
  | 'DIRECT_USER_NORM_TRIAL'
  | 'MATERIAL_APPLICABILITY_UNCOVERED'
  | 'NO_USER_NORM_BASIS'
  | 'NOT_CURRENT_REVISION'
  | 'INVALID_PAYLOAD';

export interface JudgmentStandardProjectionV1 {
  readonly eligibility: JudgmentStandardEligibility;
  readonly baseMaturity: JudgmentStandardBaseMaturity;
  readonly contested: boolean;
  readonly reviewDue: boolean;
  readonly reason: JudgmentStandardProjectionReason;
}

const DirectCommandFields = {
  commandId: z.string().trim().min(1).max(256),
  normativeText: z.string().trim().min(1).max(4_000),
  payload: JudgmentStandardPayloadV1Schema,
  temporalValidity: TemporalValiditySchema,
  materialApplicabilityCovered: z.boolean(),
  expectedP5Revision: z.number().int().nonnegative(),
  expectedJudgmentStandardFormationRevision: z.number().int().nonnegative(),
  expectedRestoreEpoch: z.number().int().nonnegative(),
} as const;

export const CreateJudgmentStandardCommandSchema = z.object(DirectCommandFields).strict();
export type CreateJudgmentStandardCommand = z.infer<typeof CreateJudgmentStandardCommandSchema>;

const JudgmentStandardCorrectionRelationSchema = z.enum(['REFINES', 'NARROWS', 'SUPERSEDES']);

export const CorrectJudgmentStandardCommandSchema = z
  .object({
    ...DirectCommandFields,
    cognitionId: z.string().trim().min(1),
    expectedRevisionId: z.string().trim().min(1),
    relation: JudgmentStandardCorrectionRelationSchema,
  })
  .strict();
export type CorrectJudgmentStandardCommand = z.infer<typeof CorrectJudgmentStandardCommandSchema>;

export interface JudgmentStandardView {
  readonly semanticForm: typeof JUDGMENT_STANDARD_SEMANTIC_FORM;
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly revisionNo: number;
  readonly normativeText: string;
  readonly payload: JudgmentStandardPayloadV1;
  readonly payloadDigest: string;
  readonly temporalValidity: TemporalValidity;
  readonly sourceRevisionId: string;
  readonly evidenceSpanId: string;
  readonly materialApplicabilityCovered: boolean;
  readonly projection: JudgmentStandardProjectionV1;
  readonly createdAtMs: number;
}

export interface JudgmentStandardCommandResult {
  readonly created: boolean;
  readonly standard: JudgmentStandardView;
}

export function canonicalJudgmentStandardPayloadV1(input: unknown): JudgmentStandardPayloadV1 {
  const payload = JudgmentStandardPayloadV1Schema.parse(input);
  return {
    trigger: {
      decisionDomain: payload.trigger.decisionDomain,
      situationSummary: payload.trigger.situationSummary,
      requiredCues: [...payload.trigger.requiredCues],
      excludedCues: [...payload.trigger.excludedCues],
    },
    judgmentMoves: payload.judgmentMoves.map((move) => ({
      kind: move.kind,
      prompt: move.prompt,
      materiality: move.materiality,
    })),
    evidenceRequirements: payload.evidenceRequirements.map((requirement) => ({
      role: requirement.role,
      description: requirement.description,
      acceptableSourceKindIds: [...requirement.acceptableSourceKindIds],
      minIndependentGroups: requirement.minIndependentGroups,
      requiresObjectiveObservation: requirement.requiresObjectiveObservation,
    })),
    applicability: {
      summary: payload.applicability.summary,
      activities: [...payload.applicability.activities],
      objects: [...payload.applicability.objects],
      toolsTechnologies: [...payload.applicability.toolsTechnologies],
      environments: [...payload.applicability.environments],
      audiences: [...payload.applicability.audiences],
    },
    recommendedObservation: payload.recommendedObservation,
  };
}
