import type { WorkshopDetailResponse } from '@sapilume/core/control-center/workshop-contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { JudgmentStandardProposalAssessment } from './JudgmentStandardProposalAssessment';

type Proposal = Extract<WorkshopDetailResponse['artifacts'][number], { readonly kind: 'PROPOSAL' }>;

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  const standard = judgmentStandardFixture();
  return {
    kind: 'PROPOSAL',
    proposalId: 'proposal-1',
    statement: { value: standard.normativeText, truncated: false },
    type: 'UserDecision',
    applicabilitySummary: { value: standard.payload.applicability.summary, truncated: false },
    allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
    temporalValidity: { kind: 'STANDING' },
    uncertainty: 0.1,
    evidenceSpans: [{ evidenceSpanId: standard.evidenceSpanId, sourceId: 'source-1' }],
    disposition: 'DEFERRED',
    judgmentStandard: {
      payload: standard.payload,
      authorEvidenceSpanId: standard.evidenceSpanId,
      applicabilityEvidenceSpanIds: [standard.evidenceSpanId],
      decisionEpisodeCount: 3,
      provenanceGroupCount: 2,
      groupProjectionGeneration: 1,
      sourceCutDigest: 'c'.repeat(64),
      admissionReasonCode: 'DIRECT_USER_NORM',
      evidenceEligible: true,
    },
    projection: {
      eligibility: 'ELIGIBLE',
      baseMaturity: 'ESTABLISHED',
      contested: true,
      reviewDue: true,
      reason: 'DIRECT_USER_NORM',
    },
    ...overrides,
  };
}

describe('JudgmentStandardProposalAssessment', () => {
  it('renders no assessment for an ordinary proposal without a judgment-standard payload', () => {
    expect(renderToStaticMarkup(<JudgmentStandardProposalAssessment artifact={proposal({ judgmentStandard: null })} locale="en" />)).toBe('');
  });

  it('shows the complete eligible assessment in Chinese', () => {
    const html = renderToStaticMarkup(<JudgmentStandardProposalAssessment artifact={proposal()} locale="zh" />);

    expect(html).toContain('准入结论');
    expect(html).toContain('证据 有效');
    expect(html).toContain('存在质疑');
    expect(html).toContain('需要复核');
    expect(html).toContain('待补观察');
    expect(html).toContain('evidence-span-1');
    expect(html).toContain('支持');
    expect(html).not.toContain('DIRECT_USER_NORM');
    expect(html).not.toContain('ESTABLISHED');
    expect(html).not.toContain('ELIGIBLE');
    expect(html).not.toContain('SUPPORT');
  });

  it('keeps the evidence basis visible when no maturity projection or observation exists', () => {
    const artifact = proposal();
    if (artifact.judgmentStandard === null) throw new Error('fixture judgment standard missing');
    const html = renderToStaticMarkup(
      <JudgmentStandardProposalAssessment
        artifact={{
          ...artifact,
          judgmentStandard: {
            ...artifact.judgmentStandard,
            payload: { ...artifact.judgmentStandard.payload, recommendedObservation: null },
            authorEvidenceSpanId: null,
            evidenceEligible: false,
          },
          projection: null,
        }}
        locale="en"
      />,
    );

    expect(html).toContain('Exact USER norm basis: missing');
    expect(html).toContain('evidence invalidated');
    expect(html).not.toContain('Maturity');
    expect(html).not.toContain('Missing observation');
  });
});
