import type { EvidenceGapRecord } from './evidence-gap-contract.js';
import type { TemporalValidity } from './cognition-domain-contract.js';
import type { JudgmentStandardPayloadV1, JudgmentStandardProjectionV1 } from './judgment-standard-contract.js';

export interface JudgmentStandardView {
  readonly semanticForm: 'JUDGMENT_STANDARD_V1';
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
  readonly gaps: readonly EvidenceGapRecord[];
  readonly createdAtMs: number;
}

export interface JudgmentStandardCommandResult {
  readonly created: boolean;
  readonly standard: JudgmentStandardView;
}
