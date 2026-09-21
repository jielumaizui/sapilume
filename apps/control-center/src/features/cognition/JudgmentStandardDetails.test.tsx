import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { JudgmentStandardDetails } from './JudgmentStandardDetails';

describe('JudgmentStandardDetails', () => {
  it('renders the tentative, ineligible and evidence-demanding branches without overstating maturity', () => {
    const base = judgmentStandardFixture();
    const markup = renderToStaticMarkup(
      <JudgmentStandardDetails
        locale="en"
        standard={judgmentStandardFixture({
          payload: {
            ...base.payload,
            trigger: { ...base.payload.trigger, excludedCues: ['The change is already independently verified.'] },
            judgmentMoves: [{ kind: 'ABSTAIN', prompt: 'Wait for independent evidence.', materiality: 'OPTIONAL' }],
            evidenceRequirements: [
              {
                ...base.payload.evidenceRequirements[0]!,
                requiresObjectiveObservation: true,
              },
            ],
            applicability: {
              summary: 'Only unresolved architecture choices.',
              activities: [],
              objects: [],
              toolsTechnologies: [],
              environments: [],
              audiences: [],
            },
            recommendedObservation: null,
          },
          projection: {
            eligibility: 'INELIGIBLE',
            baseMaturity: 'TENTATIVE',
            contested: false,
            reviewDue: false,
            reason: 'NOT_CURRENT_REVISION',
          },
        })}
      />,
    );

    expect(markup).toContain('Tentative');
    expect(markup).toContain('Not currently eligible');
    expect(markup).toContain('The change is already independently verified.');
    expect(markup).toContain('Optional');
    expect(markup).toContain('Requires objective observation');
    expect(markup).toContain('No recommended observation');
    expect(markup).toContain('Evidence gaps');
    expect(markup).toContain('Open');
  });

  it('renders challenge and review overlays independently from base maturity', () => {
    const markup = renderToStaticMarkup(
      <JudgmentStandardDetails
        locale="en"
        standard={judgmentStandardFixture({
          projection: {
            eligibility: 'ELIGIBLE',
            baseMaturity: 'ESTABLISHED',
            contested: true,
            reviewDue: true,
            reason: 'DIRECT_USER_NORM',
          },
        })}
      />,
    );

    expect(markup).toContain('Contested by eligible evidence');
    expect(markup).toContain('Review due');
  });
});
