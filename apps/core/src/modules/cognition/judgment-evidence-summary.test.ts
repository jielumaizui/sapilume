import { describe, expect, it } from 'vitest';
import { foldJudgmentEvidenceSummary } from './judgment-evidence-summary.js';

const situations = Array.from({ length: 9 }, (_, index) => ({
  situationEvidenceKey: `${index + 1}`.padStart(64, '0'),
  deliveredAtMs: index + 1,
  fidelity: 'HANDOFF_REPORTED' as const,
  ownerFactRefs: [`AGENT_HANDOFF:${index + 1}`],
}));

function input(ordinal: 3 | 6 | 9) {
  return {
    revisionId: 'revision-1',
    ordinal,
    standardPayloadDigest: 'a'.repeat(64),
    situations,
    requirements: [
      { ordinal: 0, gapId: 'gap-1', gapGeneration: 1, gapState: 'OPEN' as const, sourceCutDigest: 'b'.repeat(64) },
      { ordinal: 1, gapId: 'gap-2', gapGeneration: 2, gapState: 'PARTIALLY_ADDRESSED' as const, sourceCutDigest: 'c'.repeat(64) },
      { ordinal: 2, gapId: 'gap-3', gapGeneration: 3, gapState: 'ADDRESSED' as const, sourceCutDigest: 'd'.repeat(64) },
    ],
    evidenceSpanIds: ['evidence-2', 'evidence-1'],
    signals: [
      { signalId: 'signal-2', kind: 'REJECTS_STANDARD' },
      { signalId: 'signal-1', kind: 'AFFIRMS_STANDARD' },
      { signalId: 'signal-3', kind: 'REQUESTS_MORE_EVIDENCE' },
    ],
    failureRefs: ['failure-1'],
  };
}

describe('deterministic judgment evidence summary', () => {
  it('recomputes S3/S6/S9 from current canonical inputs without inheriting prior summary prose', () => {
    const s3 = foldJudgmentEvidenceSummary(input(3));
    const s6 = foldJudgmentEvidenceSummary(input(6));
    const s9 = foldJudgmentEvidenceSummary(input(9));
    expect(s3.coverageBitmap).toEqual(['UNKNOWN', 'PARTIAL', 'COVERED']);
    expect(s3).toMatchObject({ positiveCount: 1, negativeCount: 1, unknownCount: 1 });
    expect(s3.situationFactRefs).toHaveLength(3);
    expect(s6.situationFactRefs).toHaveLength(6);
    expect(s9.situationFactRefs).toHaveLength(9);
    expect(s3.canonicalDigest).not.toBe(s6.canonicalDigest);
    expect(foldJudgmentEvidenceSummary({ ...input(3), evidenceSpanIds: ['evidence-1', 'evidence-2'] })).toEqual(s3);
  });

  it('removes deleted evidence and challenges when the canonical fold is rebuilt', () => {
    const before = foldJudgmentEvidenceSummary(input(3));
    const after = foldJudgmentEvidenceSummary({ ...input(3), evidenceSpanIds: ['evidence-1'], signals: [] });
    expect(after.evidenceSpanIds).toEqual(['evidence-1']);
    expect(after.challengeRefs).toEqual([]);
    expect(after.canonicalDigest).not.toBe(before.canonicalDigest);
  });
});
