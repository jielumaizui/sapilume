import { z } from 'zod';
import { ApplicabilityProfileSchema } from './cognition-domain-contract.js';
import { JudgmentStandardPayloadV1Schema } from './judgment-standard-contract.js';

export const EvidenceGapStateSchema = z.enum(['OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'CLOSED_UNRESOLVED', 'INVALIDATED']);
export type EvidenceGapState = z.infer<typeof EvidenceGapStateSchema>;

export const StandardRequirementGapTargetSchema = z
  .object({
    kind: z.literal('STANDARD_REQUIREMENT'),
    judgmentRevisionId: z.string().min(1),
    requirementOrdinal: z.number().int().nonnegative(),
  })
  .strict();
export type StandardRequirementGapTarget = z.infer<typeof StandardRequirementGapTargetSchema>;

export const ReviewFindingItemGapTargetSchema = z
  .object({
    kind: z.literal('REVIEW_FINDING_ITEM'),
    judgmentRevisionId: z.string().min(1),
    reviewFindingId: z.string().min(1),
    findingItemOrdinal: z.number().int().nonnegative().max(7),
    requirementOrdinal: z.number().int().nonnegative(),
  })
  .strict();
export type ReviewFindingItemGapTarget = z.infer<typeof ReviewFindingItemGapTargetSchema>;

export const UserRequestGapTargetSchema = z
  .object({
    kind: z.literal('USER_REQUEST'),
    judgmentRevisionId: z.string().min(1),
    requirementOrdinal: z.number().int().nonnegative(),
    userEvidenceSpanId: z.string().min(1),
    situationDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullable(),
  })
  .strict();
export type UserRequestGapTarget = z.infer<typeof UserRequestGapTargetSchema>;

export const EvidenceGapTargetSchema = z.discriminatedUnion('kind', [
  StandardRequirementGapTargetSchema,
  ReviewFindingItemGapTargetSchema,
  UserRequestGapTargetSchema,
]);

export const EvidenceGapRecordSchema = z
  .object({
    gapId: z.string().min(1),
    target: EvidenceGapTargetSchema,
    requirement: JudgmentStandardPayloadV1Schema.shape.evidenceRequirements.element,
    applicability: ApplicabilityProfileSchema,
    state: EvidenceGapStateSchema,
    sourceCutDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    causalRootRef: z.string().min(1).max(512),
    autoSearchDepth: z.number().int().min(0).max(1),
    generation: z.number().int().min(1),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type EvidenceGapRecord = z.infer<typeof EvidenceGapRecordSchema>;

export interface EvidenceGapSourceCutRef {
  readonly sourceRevisionId: string;
  readonly evidenceSpanId: string;
  readonly sourceGeneration: number;
}
