import { describe, expect, it } from 'vitest';
import { externalEvidenceCoverage } from './external-evidence-relevance.js';

const span = (id: string, group: string, relation: 'SUPPORTS' | 'CHALLENGES' | 'UNRELATED', coverage: 'COMPLETE' | 'PARTIAL' | 'NONE') => ({
  evidenceSpanId: id,
  provenanceGroupKey: group,
  relation,
  coverage,
});

describe('external evidence coverage', () => {
  it('does not turn a readable but unrelated WEB result into evidence for a gap', () => {
    expect(externalEvidenceCoverage(1, [span('web-1', 'group-1', 'UNRELATED', 'NONE')])).toEqual({
      state: 'CLOSED_UNRESOLVED',
      reformulationReason: 'REQUIREMENT_NOT_COVERED',
      supportingEvidenceSpanIds: [],
    });
  });

  it('keeps related but incomplete or same-upstream evidence partial', () => {
    expect(externalEvidenceCoverage(2, [span('web-1', 'group-1', 'SUPPORTS', 'COMPLETE')]).state).toBe('PARTIALLY_ADDRESSED');
    expect(externalEvidenceCoverage(2, [span('web-1', 'group-1', 'SUPPORTS', 'COMPLETE'), span('web-2', 'group-1', 'SUPPORTS', 'COMPLETE')]).state).toBe(
      'PARTIALLY_ADDRESSED',
    );
    expect(externalEvidenceCoverage(1, [span('web-1', 'group-1', 'SUPPORTS', 'PARTIAL')]).state).toBe('PARTIALLY_ADDRESSED');
  });

  it('requires complete coverage and independent relevant provenance groups', () => {
    expect(externalEvidenceCoverage(2, [span('web-1', 'group-1', 'SUPPORTS', 'COMPLETE'), span('web-2', 'group-2', 'SUPPORTS', 'COMPLETE')])).toEqual({
      state: 'ADDRESSED',
      reformulationReason: null,
      supportingEvidenceSpanIds: ['web-1', 'web-2'],
    });
  });

  it('can satisfy a CHALLENGE requirement with independent challenging spans without treating support as challenge', () => {
    expect(externalEvidenceCoverage(1, [span('web-1', 'group-1', 'CHALLENGES', 'COMPLETE')], 'CHALLENGE').state).toBe('ADDRESSED');
    expect(externalEvidenceCoverage(1, [span('web-1', 'group-1', 'SUPPORTS', 'COMPLETE')], 'CHALLENGE').state).toBe('PARTIALLY_ADDRESSED');
  });
});
