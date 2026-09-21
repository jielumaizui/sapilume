import { z } from 'zod';
import {
  CorrectJudgmentStandardCommandSchema,
  CreateJudgmentStandardCommandSchema,
  JUDGMENT_STANDARD_SEMANTIC_FORM,
  JudgmentStandardPayloadV1Schema,
} from '../../../modules/cognition/judgment-standard-contract.js';
import { TemporalValiditySchema } from '../../../modules/cognition/cognition-domain-contract.js';
import { EvidenceGapRecordSchema } from '../../../modules/cognition/evidence-gap-contract.js';

export const CreateJudgmentStandardRequestSchema = CreateJudgmentStandardCommandSchema;
export const CorrectJudgmentStandardRequestSchema = CorrectJudgmentStandardCommandSchema.omit({ cognitionId: true });

export const JudgmentStandardProjectionV1Schema = z
  .object({
    eligibility: z.enum(['ELIGIBLE', 'INELIGIBLE']),
    baseMaturity: z.enum(['TENTATIVE', 'ESTABLISHED']),
    contested: z.boolean(),
    reviewDue: z.boolean(),
    reason: z.enum([
      'DIRECT_USER_NORM',
      'DIRECT_USER_NORM_TRIAL',
      'MATERIAL_APPLICABILITY_UNCOVERED',
      'PROVENANCE_GATE_INSUFFICIENT',
      'DIRECT_SIGNALS_NOT_AVAILABLE',
      'NO_USER_NORM_BASIS',
      'NOT_CURRENT_REVISION',
      'INVALID_PAYLOAD',
    ]),
  })
  .strict();

export const JudgmentStandardViewSchema = z
  .object({
    semanticForm: z.literal(JUDGMENT_STANDARD_SEMANTIC_FORM),
    cognitionId: z.string().min(1),
    revisionId: z.string().min(1),
    revisionNo: z.number().int().min(1),
    normativeText: z.string().min(1).max(4_000),
    payload: JudgmentStandardPayloadV1Schema,
    payloadDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    temporalValidity: TemporalValiditySchema,
    sourceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    materialApplicabilityCovered: z.boolean(),
    projection: JudgmentStandardProjectionV1Schema,
    gaps: z.array(EvidenceGapRecordSchema).max(8),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const JudgmentStandardCommandResponseSchema = z
  .object({
    created: z.boolean(),
    standard: JudgmentStandardViewSchema,
  })
  .strict();

export const P5SettingsResponseSchema = z
  .object({
    p5Enabled: z.boolean(),
    p5Revision: z.number().int().nonnegative(),
    judgmentStandardFormationEnabled: z.boolean(),
    judgmentStandardFormationRevision: z.number().int().nonnegative(),
    decisionSupportEnabled: z.boolean(),
    decisionSupportRevision: z.number().int().nonnegative(),
    restoreEpoch: z.number().int().nonnegative(),
  })
  .strict();

export const ConfigureP5SettingsRequestSchema = z
  .object({
    p5Enabled: z.boolean(),
    judgmentStandardFormationEnabled: z.boolean(),
    expectedP5Revision: z.number().int().nonnegative(),
    expectedJudgmentStandardFormationRevision: z.number().int().nonnegative(),
    decisionSupportEnabled: z.boolean().optional(),
    expectedDecisionSupportRevision: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((value) => (value.decisionSupportEnabled === undefined) === (value.expectedDecisionSupportRevision === undefined));

export type CreateJudgmentStandardRequest = z.infer<typeof CreateJudgmentStandardRequestSchema>;
export type CorrectJudgmentStandardRequest = z.infer<typeof CorrectJudgmentStandardRequestSchema>;
export type JudgmentStandardCommandResponse = z.infer<typeof JudgmentStandardCommandResponseSchema>;
export type JudgmentStandardViewResponse = z.infer<typeof JudgmentStandardViewSchema>;
export type P5SettingsResponse = z.infer<typeof P5SettingsResponseSchema>;
export type ConfigureP5SettingsRequest = z.infer<typeof ConfigureP5SettingsRequestSchema>;
