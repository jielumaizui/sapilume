import { z } from 'zod';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-domain-contract.js';
import type { CognitionRevisionHeadRecord } from '../../modules/cognition/cognition-persistence-contract.js';
import { temporalValidityFromRow } from './cognition-temporal-columns.js';

export interface CognitionRevisionHeadRow {
  cognitive_revision_id: string;
  cognition_id: string;
  revision_no: number;
  statement: string;
  cognition_type: string;
  applicability_json: string;
  allowed_influence_json: string;
  temporal_validity: string;
  effective_from_ms: number | null;
  expires_at_ms: number | null;
  uncertainty: number;
  assertion_status: string;
  created_by_operation_id: string | null;
  created_at_ms: number;
  lifecycle_state: string;
  current_revision_id: string;
}

const RevisionHeadSchema = z
  .object({
    revisionId: z.string().min(1),
    cognitionId: z.string().min(1),
    revisionNo: z.number().int().min(1),
    statement: z.string().min(1),
    type: CognitionTypeSchema,
    applicability: ApplicabilityProfileSchema,
    allowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    temporalValidity: TemporalValiditySchema,
    uncertainty: z.number().min(0).max(1),
    assertion: z.enum(['USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    createdByOperationId: z.string().min(1).nullable(),
    revisionCreatedAtMs: z.number().int().nonnegative(),
    lifecycle: z.enum(['ACTIVE', 'WITHDRAWN']),
    isCurrentHead: z.boolean(),
    deleted: z.literal(false),
  })
  .strict();

export function decodeCognitionRevisionHead(row: CognitionRevisionHeadRow): CognitionRevisionHeadRecord {
  const parsed = RevisionHeadSchema.safeParse({
    revisionId: row.cognitive_revision_id,
    cognitionId: row.cognition_id,
    revisionNo: row.revision_no,
    statement: row.statement,
    type: row.cognition_type,
    applicability: JSON.parse(row.applicability_json),
    allowedInfluence: JSON.parse(row.allowed_influence_json),
    temporalValidity: temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms),
    uncertainty: row.uncertainty,
    assertion: row.assertion_status,
    createdByOperationId: row.created_by_operation_id,
    revisionCreatedAtMs: row.created_at_ms,
    lifecycle: row.lifecycle_state,
    isCurrentHead: row.current_revision_id === row.cognitive_revision_id,
    deleted: false,
  });
  if (!parsed.success) throw new CognitionStateCorrupt();
  return parsed.data;
}
