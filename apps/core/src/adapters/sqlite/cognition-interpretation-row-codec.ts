import { z } from 'zod';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionRelationJudgmentKindSchema,
  ProposedCognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-domain-contract.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { CognitionInterpretationRecord } from '../../modules/cognition/cognition-persistence-contract.js';
import { temporalValidityFromRow } from './cognition-temporal-columns.js';

export interface CognitionInterpretationRow {
  interpretation_id: string;
  operation_id: string;
  model_call_id: string;
  round_no: number;
  statement: string;
  proposed_type: string;
  applicability_json: string;
  allowed_influence_json: string;
  temporal_validity: string;
  effective_from_ms: number | null;
  expires_at_ms: number | null;
  uncertainty: number;
  assertion_status: string;
  rationale_summary: string;
  target_span_refs_json: string;
  source_revision_refs_json: string;
  relation_kind: string | null;
  relation_revision_id: string | null;
  relation_confidence: number | null;
  relation_explanation: string | null;
  created_at_ms: number;
}

const InterpretationRecordSchema = z.object({
  interpretationId: z.string().min(1),
  operationId: z.string().min(1),
  modelCallId: z.string().min(1),
  roundNo: z.number().int().min(1),
  statement: z.string().min(1),
  proposedType: ProposedCognitionTypeSchema,
  applicability: ApplicabilityProfileSchema,
  proposedAllowedInfluence: z.array(AllowedInfluenceSchema).min(1),
  temporalValidity: TemporalValiditySchema,
  uncertainty: z.number().min(0).max(1),
  assertionStatus: z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
  rationaleSummary: z.string().max(512),
  targetSpanIds: z.array(z.string().min(1)).min(1),
  sourceRevisionIds: z.array(z.string().min(1)),
  relationKind: CognitionRelationJudgmentKindSchema.nullable(),
  relationRevisionId: z.string().min(1).nullable(),
  relationConfidence: z.number().min(0).max(1).nullable(),
  relationExplanation: z.string().max(1024).nullable(),
  createdAtMs: z.number().int(),
}).strict().superRefine((record, context) => {
  if (
    (record.relationKind === null) !== (record.relationRevisionId === null)
    || (record.relationKind === null
      && (record.relationConfidence !== null || record.relationExplanation !== null))
  ) {
    context.addIssue({
      code: 'custom',
      path: ['relationKind'],
      message: 'relation kind and revision id must be set together',
    });
  }
});

export function decodeCognitionInterpretationRow(
  row: CognitionInterpretationRow,
): CognitionInterpretationRecord {
  try {
    const parsed = InterpretationRecordSchema.safeParse({
      interpretationId: row.interpretation_id,
      operationId: row.operation_id,
      modelCallId: row.model_call_id,
      roundNo: row.round_no,
      statement: row.statement,
      proposedType: row.proposed_type,
      applicability: JSON.parse(row.applicability_json),
      proposedAllowedInfluence: JSON.parse(row.allowed_influence_json),
      temporalValidity: temporalValidityFromRow(
        row.temporal_validity,
        row.effective_from_ms,
        row.expires_at_ms,
      ),
      uncertainty: row.uncertainty,
      assertionStatus: row.assertion_status,
      rationaleSummary: row.rationale_summary,
      targetSpanIds: JSON.parse(row.target_span_refs_json),
      sourceRevisionIds: JSON.parse(row.source_revision_refs_json),
      relationKind: row.relation_kind,
      relationRevisionId: row.relation_revision_id,
      relationConfidence: row.relation_confidence,
      relationExplanation: row.relation_explanation,
      createdAtMs: row.created_at_ms,
    });
    if (parsed.success) return parsed.data;
  } catch {
    // Corrupt owner rows share one stable adapter error below.
  }
  throw new CognitionStateCorrupt();
}
