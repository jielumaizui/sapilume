import { describe, expect, it, vi } from 'vitest';
import { CognitionContextReadFacade } from '../cognition/cognition-context-read-facade.js';
import type { CognitionContextEvidencePort } from '../cognition/cognition-context-read-port.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { EvidenceReadRequest, EvidenceSpanView } from '../source-evidence/source-evidence-contract.js';
import { ContextIndexStale } from './context-errors.js';
import { ContextEvidencePackager } from './context-evidence-packager.js';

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

function reader(revisions: readonly CurrentCognitionRevision[], sourceEvidence: CognitionContextEvidencePort) {
  return new CognitionContextReadFacade({
    repository: {
      listRevisionHeads: () =>
        revisions.map((revision) => ({
          ...revision,
          lifecycle: 'ACTIVE' as const,
          isCurrentHead: true,
          deleted: false,
        })),
      listRevisionEvidenceRefsForRevisions: () =>
        revisions.flatMap((revision) =>
          revision.evidenceRefs.map((ref) => ({
            ...ref,
            revisionId: revision.revisionId,
          })),
        ),
      listConflictedRevisionIds: () => [],
    },
    sourceEvidence,
  });
}

describe('ContextEvidencePackager exact owner composition', () => {
  it('packages canonical Cognition links through byte-verified SourceEvidence reads', () => {
    const read = vi.fn(() => ({ spans: [span()] }));
    const packager = new ContextEvidencePackager({
      cognition: reader([candidate()], { read }),
    });

    expect(packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toEqual([
      {
        revision: { ...candidate(), evidenceRefs: candidate().evidenceRefs.map((ref) => ({ ...ref, revisionId: 'revision-1' })) },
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
      cognition: reader(revisions, { read: () => ({ spans }) }),
    });
    expect(() => packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toThrow(ContextIndexStale);
  });

  it('rejects duplicate or unrequested SourceEvidence rows instead of choosing one', () => {
    for (const spans of [
      [span(), span()],
      [span(), span({ evidenceSpanId: 'span-foreign' })],
    ]) {
      const packager = new ContextEvidencePackager({
        cognition: reader([candidate()], { read: () => ({ spans }) }),
      });
      expect(() => packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }])).toThrow(ContextIndexStale);
    }
  });

  it('submits one complete frozen evidence cut to the SourceEvidence batch owner', () => {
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
      cognition: reader(
        [
          candidate({ evidenceRefs: evidenceRefs.slice(0, 60) }),
          candidate({
            revisionId: 'revision-2',
            cognitionId: 'cognition-2',
            evidenceRefs: evidenceRefs.slice(60),
          }),
        ],
        { read },
      ),
    });

    expect(
      packager
        .package([
          { revisionId: 'revision-1', cognitionId: 'cognition-1' },
          { revisionId: 'revision-2', cognitionId: 'cognition-2' },
        ])
        .map(({ evidenceSpans }) => evidenceSpans.length),
    ).toEqual([60, 60]);
    expect(read.mock.calls.map(([request]) => (request.mode === 'EXACT_SPANS' ? request.evidenceSpanIds.length : -1))).toEqual([120]);
  });

  it('packages a 101-reference current head without dropping any BASIS citation', () => {
    const evidenceRefs = Array.from({ length: 101 }, (_, ordinal) => ({
      evidenceSpanId: `span-${ordinal}`,
      sourceRevisionId: `source-revision-${ordinal}`,
      linkRole: 'BASIS' as const,
      ordinal,
    }));
    const read = vi.fn((request: EvidenceReadRequest) => ({
      spans:
        request.mode === 'EXACT_SPANS'
          ? request.evidenceSpanIds.map((evidenceSpanId) => {
              const ordinal = Number(evidenceSpanId.slice(5));
              return span({ evidenceSpanId, sourceRevisionId: `source-revision-${ordinal}` });
            })
          : [],
    }));
    const packager = new ContextEvidencePackager({
      cognition: reader([candidate({ evidenceRefs })], { read }),
    });

    const packaged = packager.package([{ revisionId: 'revision-1', cognitionId: 'cognition-1' }]);
    expect(packaged[0]?.revision.evidenceRefs).toHaveLength(101);
    expect(packaged[0]?.evidenceSpans).toHaveLength(101);
    expect(packaged[0]?.evidenceContents).toHaveLength(101);
    expect(read).toHaveBeenCalledOnce();
  });
});
