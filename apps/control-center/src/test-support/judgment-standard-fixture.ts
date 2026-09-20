import type { JudgmentStandardViewResponse } from '@sapilume/core/control-center/judgment-contract';

export function judgmentStandardFixture(overrides: Partial<JudgmentStandardViewResponse> = {}): JudgmentStandardViewResponse {
  return {
    semanticForm: 'JUDGMENT_STANDARD_V1',
    cognitionId: 'cognition-standard-1',
    revisionId: 'cognitive-revision-1',
    revisionNo: 1,
    normativeText: 'Choose reversible changes when evidence is incomplete.',
    payload: {
      trigger: {
        decisionDomain: 'architecture changes',
        situationSummary: 'Evidence is incomplete and rollback matters.',
        requiredCues: ['uncertain evidence'],
        excludedCues: [],
      },
      judgmentMoves: [{ kind: 'SEEK_COUNTEREVIDENCE', prompt: 'Look for evidence that the change is unsafe.', materiality: 'REQUIRED' }],
      evidenceRequirements: [
        {
          role: 'CHALLENGE',
          description: 'An independent source must challenge the proposed change.',
          acceptableSourceKindIds: ['USER_COMMAND', 'FILE'],
          minIndependentGroups: 1,
          requiresObjectiveObservation: false,
        },
      ],
      applicability: {
        summary: 'Architecture changes with incomplete evidence.',
        activities: ['implementation'],
        objects: ['architecture'],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      recommendedObservation: 'Verify that rollback remains possible.',
    },
    payloadDigest: 'a'.repeat(64),
    temporalValidity: { kind: 'STANDING' },
    sourceRevisionId: 'source-revision-1',
    evidenceSpanId: 'evidence-span-1',
    materialApplicabilityCovered: true,
    projection: {
      eligibility: 'ELIGIBLE',
      baseMaturity: 'ESTABLISHED',
      contested: false,
      reviewDue: false,
      reason: 'DIRECT_USER_NORM',
    },
    createdAtMs: 1,
    ...overrides,
  };
}
