import { describe, expect, it, vi } from 'vitest';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { EvidenceReadRequest, EvidenceSpanView } from '../source-evidence/source-evidence-contract.js';
import { ContextEvidencePackager } from './context-evidence-packager.js';
import { CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX, ContextIndexStale } from './context-contract.js';

const candidate = (overrides: Partial<CurrentCognitionRevision> = {}): CurrentCognitionRevision => ({
  revisionId: 'revision-1',
  cognitionId: 'cognition-1',
  statement: 'Use the canonical owner.',
  type: 'UserDirective',
  applicability: {
    summary: 'coding',
    activities: [],
    objects: [],
    toolsTechnologies: [],
    environments: [],
    audiences: [],
  },
  allowedInfluence: ['RETRIEVAL'],
  temporalValidity: { kind: 'STANDING' },
  uncertainty: 0,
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
});

const span = (overrides: Partial<EvidenceSpanView> = {}): EvidenceSpanView => ({
  evidenceSpanId: 'span-1',
  evidenceId: 'evidence-1',
  sourceRevisionId: 'source-revision-1',
  sourceId: 'source-1',
  revisionSeq: 1,
  fragmentOrdinal: 0,
  role: 'USER',
  occurredAtMs: 1,
  capturedAtMs: 1,
  receivedAtMs: 1,
  startUtf8Byte: 0,
  endUtf8Byte: 24,
  quoteSha256: 'a'.repeat(64),
  lineStart: 1,
  lineEnd: 1,
  quote: 'Use the canonical owner.',
  eligibleForCognition: true,
  eligibleForContext: true,
  ...overrides,
});

describe('ContextEvidencePackager exact owner composition', () => {
  it('packages canonical Cognition links through byte-verified SourceEvidence reads', () => {
    const read = vi.fn(() => ({ spans: [span()] }));
    const packager = new ContextEvidencePackager({
      cognition: { readCurrent: () => [candidate()] },
      sourceEvidence: { read },
    });

    expect(packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toEqual([
      {
        revision: candidate(),
        evidenceSpans: [
          {
            evidenceSpanId: 'span-1',
            sourceRevisionId: 'source-revision-1',
            sourceId: 'source-1',
            revisionSeq: 1,
            fragmentOrdinal: 0,
            role: 'USER',
            linkRole: 'BASIS',
            linkOrdinal: 0,
            startUtf8Byte: 0,
            endUtf8Byte: 24,
            quoteSha256: 'a'.repeat(64),
            lineStart: 1,
            lineEnd: 1,
          },
        ],
        evidenceContents: [
          {
            evidenceSpanId: 'span-1',
            quoteSha256: 'a'.repeat(64),
            quote: 'Use the canonical owner.',
          },
        ],
      },
    ]);
    expect(read).toHaveBeenCalledWith({
      mode: 'EXACT_SPANS',
      purpose: 'CONTEXT_PACKAGING',
      evidenceSpanIds: ['span-1'],
    });
  });

  it.each([
    ['head drift', [], [span()]],
    ['source revision drift', [candidate()], [span({ sourceRevisionId: 'source-revision-2' })]],
    ['deleted content', [candidate()], [span({ eligibleForContext: false, quote: '' })]],
    ['missing span', [candidate()], []],
  ] as const)('fails the whole child stage on %s', (_label, revisions, spans) => {
    const packager = new ContextEvidencePackager({
      cognition: { readCurrent: () => revisions },
      sourceEvidence: { read: () => ({ spans }) },
    });
    expect(() => packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toThrow(ContextIndexStale);
  });

  it('rejects duplicate or unrequested SourceEvidence rows instead of choosing one', () => {
    for (const spans of [
      [span(), span()],
      [span(), span({ evidenceSpanId: 'span-foreign' })],
    ]) {
      const packager = new ContextEvidencePackager({
        cognition: { readCurrent: () => [candidate()] },
        sourceEvidence: { read: () => ({ spans }) },
      });
      expect(() => packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toThrow(ContextIndexStale);
    }
  });

  it('batches owner reads without exceeding the per-candidate package bound', () => {
    const evidenceRefs = Array.from({ length: 120 }, (_, ordinal) => ({
      evidenceSpanId: `span-${ordinal}`,
      sourceRevisionId: `source-revision-${ordinal}`,
      linkRole: 'BASIS' as const,
      ordinal,
    }));
    const read = vi.fn((request: EvidenceReadRequest) => {
      if (request.mode !== 'EXACT_SPANS') throw new Error('unexpected evidence read mode');
      return {
        spans: request.evidenceSpanIds.map((evidenceSpanId) => {
          const ordinal = Number(evidenceSpanId.slice(5));
          return span({
            evidenceSpanId,
            evidenceId: `evidence-${ordinal}`,
            sourceRevisionId: `source-revision-${ordinal}`,
            sourceId: `source-${ordinal}`,
          });
        }),
      };
    });
    const packager = new ContextEvidencePackager({
      cognition: {
        readCurrent: () => [
          candidate({ evidenceRefs: evidenceRefs.slice(0, 60) }),
          candidate({
            revisionId: 'revision-2',
            cognitionId: 'cognition-2',
            evidenceRefs: evidenceRefs.slice(60),
          }),
        ],
      },
      sourceEvidence: { read },
    });

    expect(
      packager
        .package([
          { revisionId: 'revision-1', cognitionId: 'cognition-1' },
          { revisionId: 'revision-2', cognitionId: 'cognition-2' },
        ])
        .map(({ evidenceSpans }) => evidenceSpans.length),
    ).toEqual([60, 60]);
    expect(read.mock.calls.map(([request]) => (request.mode === 'EXACT_SPANS' ? request.evidenceSpanIds.length : -1))).toEqual([100, 20]);
  });

  it('rejects an overbound candidate before reading SourceEvidence', () => {
    const read = vi.fn();
    const evidenceRefs = Array.from(
      {
        length: CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX + 1,
      },
      (_, ordinal) => ({
        evidenceSpanId: `span-${ordinal}`,
        sourceRevisionId: `source-revision-${ordinal}`,
        linkRole: 'BASIS' as const,
        ordinal,
      }),
    );
    const packager = new ContextEvidencePackager({
      cognition: { readCurrent: () => [candidate({ evidenceRefs })] },
      sourceEvidence: { read },
    });

    expect(() => packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toThrow(ContextIndexStale);
    expect(read).not.toHaveBeenCalled();
  });
});
