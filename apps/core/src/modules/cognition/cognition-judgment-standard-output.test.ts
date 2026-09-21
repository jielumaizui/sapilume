import { describe, expect, it } from 'vitest';
import { cognitionJudgmentStandardBatchIssue, type CognitionInterpretationBatch } from './cognition-model-port.js';

const applicability = {
  summary: 'Dependency selection',
  activities: ['dependency selection'],
  objects: ['dependency'],
  toolsTechnologies: [],
  environments: ['production'],
  audiences: [],
};

const standard = {
  payload: {
    trigger: {
      decisionDomain: 'dependency selection',
      situationSummary: 'A production dependency has reversal cost.',
      requiredCues: ['production dependency'],
      excludedCues: [],
    },
    judgmentMoves: [{ kind: 'COMPARE' as const, prompt: 'Compare reversal cost.', materiality: 'REQUIRED' as const }],
    evidenceRequirements: [
      {
        role: 'SUPPORT' as const,
        description: 'Record migration cost.',
        acceptableSourceKindIds: ['USER_COMMAND' as const],
        minIndependentGroups: 1,
        requiresObjectiveObservation: false,
      },
    ],
    applicability,
    recommendedObservation: null,
  },
  authorEvidenceSpanId: 'span-1',
  applicabilityEvidenceSpanIds: ['span-1'],
};

function batch(type: 'UserDecision' | 'ProcedureHypothesis'): CognitionInterpretationBatch {
  return {
    interpretations: [
      {
        statement: 'Always compare reversal cost.',
        type,
        targetSpanIds: ['span-1'],
        sourceRevisionIds: ['source-revision-1'],
        applicability,
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        assertionStatus: 'AUTO_DERIVED',
        confidence: 0.9,
        rationaleSummary: 'Exact synthetic basis.',
        relations: [],
        judgmentStandard: standard,
      },
    ],
  };
}

describe('JudgmentStandard extraction output boundary', () => {
  it('keeps ProcedureHypothesis Workshop-only instead of accepting it as a structured standard', () => {
    const request = {
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' as const,
      spans: [
        {
          spanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          role: 'USER' as const,
          evidenceTime: { occurredAtMs: null, capturedAtMs: 1, receivedAtMs: 1 },
          bodyText: 'Always compare reversal cost.',
        },
      ],
    };

    expect(cognitionJudgmentStandardBatchIssue(batch('UserDecision'), request)).toBeNull();
    expect(cognitionJudgmentStandardBatchIssue(batch('ProcedureHypothesis'), request)).toBe('judgment-standard-structure-missing');
  });

  it('rejects mismatched applicability and an author edge that is not exact USER evidence', () => {
    const base = batch('UserDecision');
    const interpretation = base.interpretations[0]!;
    const mismatched: CognitionInterpretationBatch = {
      interpretations: [
        {
          ...interpretation,
          judgmentStandard: {
            ...interpretation.judgmentStandard!,
            payload: {
              ...interpretation.judgmentStandard!.payload,
              applicability: { ...applicability, summary: 'Different scope' },
            },
          },
        },
      ],
    };
    const userRequest = {
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' as const,
      spans: [
        {
          spanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          role: 'USER' as const,
          evidenceTime: { occurredAtMs: null, capturedAtMs: 1, receivedAtMs: 1 },
          bodyText: 'Always compare reversal cost.',
        },
      ],
    };
    expect(cognitionJudgmentStandardBatchIssue(mismatched, userRequest)).toBe('judgment-standard-applicability-mismatch');
    expect(
      cognitionJudgmentStandardBatchIssue(batch('UserDecision'), {
        ...userRequest,
        spans: [{ ...userRequest.spans[0]!, role: 'DOCUMENT' as const }],
      }),
    ).toBe('judgment-standard-author-edge-invalid');
  });
});
