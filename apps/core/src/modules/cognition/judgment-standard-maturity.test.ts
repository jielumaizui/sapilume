import { describe, expect, it } from 'vitest';
import { deriveJudgmentStandardProjectionV1 } from './judgment-standard-maturity.js';

const payload = {
  trigger: {
    decisionDomain: 'dependency choices',
    situationSummary: 'Choose a production dependency',
    requiredCues: ['maintenance history'],
    excludedCues: [],
  },
  judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
  evidenceRequirements: [
    {
      role: 'SUPPORT',
      description: 'Use primary maintenance records',
      acceptableSourceKindIds: ['FILE'],
      minIndependentGroups: 2,
      requiresObjectiveObservation: false,
    },
  ],
  applicability: {
    summary: 'Production dependency choices',
    activities: ['software design'],
    objects: ['dependencies'],
    toolsTechnologies: [],
    environments: ['production'],
    audiences: [],
  },
  recommendedObservation: null,
} as const;

describe('JudgmentStandard composite maturity', () => {
  it('keeps provenance counts diagnostic and derives challenge/review overlays independently', () => {
    expect(
      deriveJudgmentStandardProjectionV1({
        currentRevision: true,
        exactUserNormBasisReadable: true,
        materialApplicabilityCovered: true,
        normativeText: 'I always check maintenance history before choosing a production dependency.',
        payload,
        independentDecisionEpisodeCount: 3,
        independentProvenanceGroupCount: 2,
        materialChallengePresent: true,
        temporalReviewDue: true,
      }),
    ).toEqual({
      eligibility: 'ELIGIBLE',
      baseMaturity: 'ESTABLISHED',
      contested: true,
      reviewDue: true,
      reason: 'DIRECT_USER_NORM',
    });
  });

  it('does not let repeated episodes from one provenance group establish a proposal', () => {
    expect(
      deriveJudgmentStandardProjectionV1({
        currentRevision: false,
        proposal: true,
        exactUserNormBasisReadable: true,
        materialApplicabilityCovered: true,
        normativeText: 'Check maintenance before adopting a dependency.',
        payload,
        independentDecisionEpisodeCount: 3,
        independentProvenanceGroupCount: 1,
        materialChallengePresent: false,
        temporalReviewDue: false,
      }),
    ).toEqual({
      eligibility: 'INELIGIBLE',
      baseMaturity: 'TENTATIVE',
      contested: false,
      reviewDue: false,
      reason: 'PROVENANCE_GATE_INSUFFICIENT',
    });
  });

  it('keeps structurally sufficient automatic proposals Workshop-only until canonical direct signals exist', () => {
    expect(
      deriveJudgmentStandardProjectionV1({
        currentRevision: false,
        proposal: true,
        exactUserNormBasisReadable: true,
        materialApplicabilityCovered: true,
        normativeText: 'Check maintenance before adopting a dependency.',
        payload,
        independentDecisionEpisodeCount: 3,
        independentProvenanceGroupCount: 2,
        materialChallengePresent: false,
        temporalReviewDue: false,
      }),
    ).toEqual({
      eligibility: 'INELIGIBLE',
      baseMaturity: 'TENTATIVE',
      contested: false,
      reviewDue: false,
      reason: 'DIRECT_SIGNALS_NOT_AVAILABLE',
    });
  });

  it('does not let external evidence replace the exact USER norm basis', () => {
    expect(
      deriveJudgmentStandardProjectionV1({
        currentRevision: false,
        proposal: true,
        exactUserNormBasisReadable: false,
        materialApplicabilityCovered: true,
        normativeText: 'Check maintenance before adopting a dependency.',
        payload,
        independentDecisionEpisodeCount: 3,
        independentProvenanceGroupCount: 2,
        canonicalDirectSignalCount: 2,
      }),
    ).toMatchObject({ eligibility: 'INELIGIBLE', reason: 'NO_USER_NORM_BASIS' });
  });

  it('reports a deleted USER norm basis before the resulting provenance shortfall', () => {
    expect(
      deriveJudgmentStandardProjectionV1({
        currentRevision: false,
        proposal: true,
        exactUserNormBasisReadable: false,
        materialApplicabilityCovered: true,
        normativeText: 'Check maintenance before adopting a dependency.',
        payload,
        independentDecisionEpisodeCount: 0,
        independentProvenanceGroupCount: 0,
        canonicalDirectSignalCount: 2,
      }),
    ).toMatchObject({ eligibility: 'INELIGIBLE', reason: 'NO_USER_NORM_BASIS' });
  });
});
