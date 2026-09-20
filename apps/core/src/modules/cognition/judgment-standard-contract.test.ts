import { describe, expect, it } from 'vitest';
import { COGNITION_TYPES } from './cognition-domain-contract.js';
import { JudgmentStandardPayloadV1Schema, canonicalJudgmentStandardPayloadV1 } from './judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from './judgment-standard-digest.js';
import { deriveJudgmentStandardProjectionV1 } from './judgment-standard-maturity.js';

const payload = {
  trigger: {
    decisionDomain: 'technical choices',
    situationSummary: 'Choose a dependency for a production service',
    requiredCues: ['maintenance history', 'exit cost'],
    excludedCues: ['popularity alone'],
  },
  judgmentMoves: [
    { kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' },
    { kind: 'SEEK_COUNTEREVIDENCE', prompt: 'Look for unresolved failures', materiality: 'OPTIONAL' },
  ],
  evidenceRequirements: [
    {
      role: 'SUPPORT',
      description: 'Use primary maintenance records',
      acceptableSourceKindIds: ['FILE', 'USER_COMMAND'],
      minIndependentGroups: 1,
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
  recommendedObservation: 'Review the latest two release cycles',
} as const;

describe('JudgmentStandardPayloadV1', () => {
  it('keeps JudgmentStandard as a structured UserDecision instead of a seventh Cognition type', () => {
    expect(COGNITION_TYPES).toEqual(['UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning']);
    expect(COGNITION_TYPES).not.toContain('JudgmentStandard');
  });

  it('normalizes the strict payload and produces one stable canonical digest', () => {
    const withWhitespace = {
      ...payload,
      trigger: {
        decisionDomain: '  technical choices ',
        situationSummary: 'Choose a dependency for a production service  ',
        requiredCues: [' maintenance history', 'exit cost '],
        excludedCues: [' popularity alone '],
      },
    };

    const canonical = canonicalJudgmentStandardPayloadV1(withWhitespace);
    expect(canonical.trigger).toEqual(payload.trigger);
    expect(judgmentStandardPayloadDigest(withWhitespace)).toMatch(/^[a-f0-9]{64}$/u);
    expect(judgmentStandardPayloadDigest(withWhitespace)).toBe(judgmentStandardPayloadDigest(canonical));
    expect(canonical.judgmentMoves.map((move) => move.kind)).toEqual(['CHECK', 'SEEK_COUNTEREVIDENCE']);
  });

  it('rejects incomplete, duplicated, and unknown structured fields', () => {
    expect(JudgmentStandardPayloadV1Schema.safeParse({ ...payload, judgmentMoves: [] }).success).toBe(false);
    expect(
      JudgmentStandardPayloadV1Schema.safeParse({
        ...payload,
        trigger: { ...payload.trigger, requiredCues: ['maintenance history', 'maintenance history'] },
      }).success,
    ).toBe(false);
    expect(JudgmentStandardPayloadV1Schema.safeParse({ ...payload, confidence: 0.9 }).success).toBe(false);
  });
});

describe('deriveJudgmentStandardProjectionV1', () => {
  const directBasis = {
    currentRevision: true,
    exactUserNormBasisReadable: true,
    materialApplicabilityCovered: true,
    normativeText: 'I will always use this rule when choosing a production dependency.',
    payload,
  } as const;

  it('establishes only a current, readable exact USER norm with covered material applicability', () => {
    expect(deriveJudgmentStandardProjectionV1(directBasis)).toEqual({
      eligibility: 'ELIGIBLE',
      baseMaturity: 'ESTABLISHED',
      contested: false,
      reviewDue: false,
      reason: 'DIRECT_USER_NORM',
    });
  });

  it('keeps trial language and uncovered material applicability tentative', () => {
    expect(deriveJudgmentStandardProjectionV1({ ...directBasis, normativeText: '先试用这条规则，再决定是否长期采用。' })).toMatchObject({
      eligibility: 'ELIGIBLE',
      baseMaturity: 'TENTATIVE',
      reason: 'DIRECT_USER_NORM_TRIAL',
    });
    expect(deriveJudgmentStandardProjectionV1({ ...directBasis, materialApplicabilityCovered: false })).toMatchObject({
      eligibility: 'ELIGIBLE',
      baseMaturity: 'TENTATIVE',
      reason: 'MATERIAL_APPLICABILITY_UNCOVERED',
    });
  });

  it('does not admit a non-USER, unreadable, stale, or invalid basis', () => {
    expect(deriveJudgmentStandardProjectionV1({ ...directBasis, exactUserNormBasisReadable: false })).toMatchObject({
      eligibility: 'INELIGIBLE',
      reason: 'NO_USER_NORM_BASIS',
    });
    expect(deriveJudgmentStandardProjectionV1({ ...directBasis, currentRevision: false })).toMatchObject({
      eligibility: 'INELIGIBLE',
      reason: 'NOT_CURRENT_REVISION',
    });
    expect(deriveJudgmentStandardProjectionV1({ ...directBasis, payload: { ...payload, evidenceRequirements: [] } })).toMatchObject({
      eligibility: 'INELIGIBLE',
      reason: 'INVALID_PAYLOAD',
    });
  });
});
