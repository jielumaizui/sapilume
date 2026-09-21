import { JudgmentStandardPayloadV1Schema, type JudgmentStandardProjectionReason, type JudgmentStandardProjectionV1 } from './judgment-standard-contract.js';

interface JudgmentStandardProjectionInputV1 {
  readonly currentRevision: boolean;
  readonly proposal?: boolean;
  readonly exactUserNormBasisReadable: boolean;
  readonly materialApplicabilityCovered: boolean;
  readonly normativeText: string;
  readonly payload: unknown;
  readonly independentDecisionEpisodeCount?: number;
  readonly independentProvenanceGroupCount?: number;
  readonly canonicalDirectSignalCount?: number;
  readonly materialChallengePresent?: boolean;
  readonly temporalReviewDue?: boolean;
}

const TRIAL_OR_UNCERTAINTY = /(?:试用|试行|尝试|暂定|暂时|不确定|还不确定|先看看|for now|not sure|uncertain|tentative|trial|experiment|maybe|might)/iu;

function ineligible(
  reason: JudgmentStandardProjectionReason,
  overlays: Pick<JudgmentStandardProjectionV1, 'contested' | 'reviewDue'> = { contested: false, reviewDue: false },
): JudgmentStandardProjectionV1 {
  return {
    eligibility: 'INELIGIBLE',
    baseMaturity: 'TENTATIVE',
    ...overlays,
    reason,
  };
}

/**
 * The single P5 maturity projection owner. Direct standards and structured
 * evidence proposals share this function instead of creating another maturity
 * state machine; later signal owners add facts to the same input.
 */
export function deriveJudgmentStandardProjectionV1(input: JudgmentStandardProjectionInputV1): JudgmentStandardProjectionV1 {
  const overlays = {
    contested: input.materialChallengePresent ?? false,
    reviewDue: input.temporalReviewDue ?? false,
  };
  if (!JudgmentStandardPayloadV1Schema.safeParse(input.payload).success) return ineligible('INVALID_PAYLOAD', overlays);
  if (input.proposal === true) {
    if ((input.independentDecisionEpisodeCount ?? 0) < 3 || (input.independentProvenanceGroupCount ?? 0) < 2) {
      return ineligible('PROVENANCE_GATE_INSUFFICIENT', overlays);
    }
    if (!input.exactUserNormBasisReadable) return ineligible('NO_USER_NORM_BASIS', overlays);
    // P5-04 owns the first canonical direct-signal producer. P5-02 therefore
    // keeps every machine-derived proposal in Workshop even after its local
    // episode/provenance gate is structurally sufficient.
    if ((input.canonicalDirectSignalCount ?? 0) < 2) return ineligible('DIRECT_SIGNALS_NOT_AVAILABLE', overlays);
  } else {
    if (!input.currentRevision) return ineligible('NOT_CURRENT_REVISION', overlays);
    if (!input.exactUserNormBasisReadable) return ineligible('NO_USER_NORM_BASIS', overlays);
  }

  if (!input.materialApplicabilityCovered) {
    return {
      eligibility: 'ELIGIBLE',
      baseMaturity: 'TENTATIVE',
      ...overlays,
      reason: 'MATERIAL_APPLICABILITY_UNCOVERED',
    };
  }
  if (TRIAL_OR_UNCERTAINTY.test(input.normativeText)) {
    return {
      eligibility: 'ELIGIBLE',
      baseMaturity: 'TENTATIVE',
      ...overlays,
      reason: 'DIRECT_USER_NORM_TRIAL',
    };
  }
  return {
    eligibility: 'ELIGIBLE',
    baseMaturity: 'ESTABLISHED',
    ...overlays,
    reason: 'DIRECT_USER_NORM',
  };
}
