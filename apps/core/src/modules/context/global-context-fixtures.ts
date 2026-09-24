import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { JudgmentStandardView } from '../cognition/judgment-standard-view.js';

export function revision(revisionId: string, overrides: Partial<CurrentCognitionRevision> = {}): CurrentCognitionRevision {
  return {
    revisionId,
    cognitionId: `cognition-${revisionId}`,
    statement: `blue policy ${revisionId}`,
    type: 'UserPreference',
    applicability: {
      summary: 'coding work',
      activities: ['coding'],
      objects: [],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    allowedInfluence: ['RETRIEVAL'],
    temporalValidity: { kind: 'STANDING' },
    uncertainty: 0.1,
    assertion: 'USER_CONFIRMED',
    provenanceHealth: 'HEALTHY',
    conflictNotice: null,
    revisionCreatedAtMs: 1,
    sourceIds: ['source-1'],
    evidenceRefs: [
      {
        evidenceSpanId: 'span-1',
        sourceRevisionId: 'source-revision-1',
        linkRole: 'BASIS',
        ordinal: 0,
      },
    ],
    ...overrides,
  };
}

export function structuredStandard(normativeText: string, domain: string, requiredCues: string[], challenge = false): JudgmentStandardView {
  return {
    semanticForm: 'JUDGMENT_STANDARD_V1',
    cognitionId: 'cognition-structured-standard',
    revisionId: 'structured-standard',
    revisionNo: 1,
    normativeText,
    payload: {
      trigger: { decisionDomain: domain, situationSummary: domain, requiredCues, excludedCues: [] },
      judgmentMoves: [{ kind: 'CHECK', prompt: requiredCues[0]!, materiality: 'REQUIRED' }],
      evidenceRequirements: challenge
        ? [
            {
              role: 'CHALLENGE',
              description: 'independent counterexample',
              acceptableSourceKindIds: ['FILE'],
              minIndependentGroups: 1,
              requiresObjectiveObservation: false,
            },
          ]
        : [],
      applicability: { summary: domain, activities: [], objects: [domain], toolsTechnologies: [], environments: [], audiences: [] },
      recommendedObservation: null,
    },
    payloadDigest: 'a'.repeat(64),
    temporalValidity: { kind: 'STANDING' },
    sourceRevisionId: 'source-revision-1',
    evidenceSpanId: 'span-1',
    materialApplicabilityCovered: true,
    projection: { eligibility: 'ELIGIBLE', baseMaturity: 'ESTABLISHED', contested: false, reviewDue: false, reason: 'DIRECT_USER_NORM' },
    gaps: [],
    createdAtMs: 1,
  };
}
