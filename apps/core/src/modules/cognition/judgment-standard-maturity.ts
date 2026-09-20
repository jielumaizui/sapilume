import { JudgmentStandardPayloadV1Schema, type JudgmentStandardProjectionReason, type JudgmentStandardProjectionV1 } from './judgment-standard-contract.js';

interface JudgmentStandardProjectionInputV1 {
  readonly currentRevision: boolean;
  readonly exactUserNormBasisReadable: boolean;
  readonly materialApplicabilityCovered: boolean;
  readonly normativeText: string;
  readonly payload: unknown;
}

const TRIAL_OR_UNCERTAINTY = /(?:试用|试行|尝试|暂定|暂时|不确定|还不确定|先看看|for now|not sure|uncertain|tentative|trial|experiment|maybe|might)/iu;

function ineligible(reason: JudgmentStandardProjectionReason): JudgmentStandardProjectionV1 {
  return {
    eligibility: 'INELIGIBLE',
    baseMaturity: 'TENTATIVE',
    contested: false,
    reviewDue: false,
    reason,
  };
}

/**
 * The single P5 maturity projection owner. P5-01 deliberately implements only
 * the direct exact-USER branch; later proposal and overlay facts extend this
 * function instead of creating another maturity state machine.
 */
export function deriveJudgmentStandardProjectionV1(input: JudgmentStandardProjectionInputV1): JudgmentStandardProjectionV1 {
  if (!input.currentRevision) return ineligible('NOT_CURRENT_REVISION');
  if (!input.exactUserNormBasisReadable) return ineligible('NO_USER_NORM_BASIS');
  if (!JudgmentStandardPayloadV1Schema.safeParse(input.payload).success) return ineligible('INVALID_PAYLOAD');

  if (!input.materialApplicabilityCovered) {
    return {
      eligibility: 'ELIGIBLE',
      baseMaturity: 'TENTATIVE',
      contested: false,
      reviewDue: false,
      reason: 'MATERIAL_APPLICABILITY_UNCOVERED',
    };
  }
  if (TRIAL_OR_UNCERTAINTY.test(input.normativeText)) {
    return {
      eligibility: 'ELIGIBLE',
      baseMaturity: 'TENTATIVE',
      contested: false,
      reviewDue: false,
      reason: 'DIRECT_USER_NORM_TRIAL',
    };
  }
  return {
    eligibility: 'ELIGIBLE',
    baseMaturity: 'ESTABLISHED',
    contested: false,
    reviewDue: false,
    reason: 'DIRECT_USER_NORM',
  };
}
