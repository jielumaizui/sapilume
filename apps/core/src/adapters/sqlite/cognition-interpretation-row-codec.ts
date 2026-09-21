import { z } from 'zod';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionRelationJudgmentSchema,
  ProposedCognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-domain-contract.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { CognitionInterpretationRecord } from '../../modules/cognition/cognition-persistence-contract.js';
import { CognitionInterpretationJudgmentStandardSchema } from '../../modules/cognition/cognition-model-port.js';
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
  relation_judgments_json: string;
  judgment_standard_payload_json: string | null;
  judgment_standard_author_evidence_span_id: string | null;
  judgment_standard_applicability_evidence_span_refs_json: string | null;
  created_at_ms: number;
}

const InterpretationRecordSchema = z
  .object({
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
    relationJudgments: z.array(CognitionRelationJudgmentSchema).max(8),
    judgmentStandard: CognitionInterpretationJudgmentStandardSchema.nullable(),
    createdAtMs: z.number().int(),
  })
  .strict();

export function decodeCognitionInterpretationRow(row: CognitionInterpretationRow): CognitionInterpretationRecord {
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
      temporalValidity: temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms),
      uncertainty: row.uncertainty,
      assertionStatus: row.assertion_status,
      rationaleSummary: row.rationale_summary,
      targetSpanIds: JSON.parse(row.target_span_refs_json),
      sourceRevisionIds: JSON.parse(row.source_revision_refs_json),
      relationJudgments: JSON.parse(row.relation_judgments_json),
      judgmentStandard:
        row.judgment_standard_payload_json == null || row.judgment_standard_applicability_evidence_span_refs_json == null
          ? null
          : {
              payload: JSON.parse(row.judgment_standard_payload_json),
              authorEvidenceSpanId: row.judgment_standard_author_evidence_span_id,
              applicabilityEvidenceSpanIds: JSON.parse(row.judgment_standard_applicability_evidence_span_refs_json),
            },
      createdAtMs: row.created_at_ms,
    });
    if (parsed.success) return parsed.data;
  } catch {
    // Corrupt owner rows share one stable adapter error below.
  }
  throw new CognitionStateCorrupt();
}
