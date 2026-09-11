// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';
import { EvidenceAnswerResults } from './EvidenceAnswerResults';

const READ_MODEL_META = {
  schemaVersion: 1 as const,
  ownerWatermark: 1,
  latestWrittenOwnerWatermark: 1,
  displayCacheGeneration: 1,
  permissionGeneration: 1,
  deletionGeneration: 0,
  readiness: 'CURRENT' as const,
  backlogCount: 0,
  lastErrorCode: null,
};

const RESPONSE = {
  query: 'grounded',
  groups: {
    cognitions: [
      {
        id: 'cognition-1',
        title: 'Grounded claim',
        detail: 'FACT',
        occurredAtMs: 1,
        evidenceSpans: [
          {
            evidenceSpanId: 'span-1',
            sourceRevisionId: 'revision-1',
            sourceId: 'source-1',
            revisionSeq: 1,
            fragmentOrdinal: 0,
            role: 'USER',
            linkRole: 'BASIS',
            linkOrdinal: 0,
            startUtf8Byte: 0,
            endUtf8Byte: 4,
            quoteSha256: 'a'.repeat(64),
            lineStart: 1,
            lineEnd: 1,
          },
        ],
      },
    ],
    sources: [],
    workshopArtifacts: [],
  },
  projections: {
    cognitions: 'CURRENT',
    sources: READ_MODEL_META,
    workshop: READ_MODEL_META,
  },
  cognitionRetrieval: {
    state: 'CURRENT',
    trace: {
      evaluatedAtMs: 1,
      cognitionWatermark: '1',
      contextWatermark: 1,
      eligibilityDigest: 'c'.repeat(64),
      deletionGeneration: 0,
      eligibleCount: 1,
      rejectionCounts: {
        DELIVERY_DENIED: 0,
        INFLUENCE_NOT_RETRIEVAL: 0,
        NOT_YET_EFFECTIVE: 0,
        TEMPORALLY_EXPIRED: 0,
      },
      lexicalCandidateCount: 1,
      lexicalState: 'USED',
      vectorCandidateCount: 0,
      vectorState: 'DISABLED_INDEX',
      vectorReceipt: null,
      relationCandidateCount: 0,
      relationState: 'NOT_USED_NO_MATCHES',
      rerankCandidateCount: 1,
      rerankState: 'DISABLED_PROFILE',
      rerankReceipt: null,
    },
  },
  evidenceAnswer: {
    kind: 'ANSWER',
    claims: [{ text: 'The grounded answer.', evidenceSpanIds: ['span-1'] }],
    qualificationId: 'qualification-1',
    bindingDigest: 'b'.repeat(64),
    retrievalMode: 'L1V0N0R0',
    permissionId: 'permission-1',
    permissionGeneration: 1,
  },
} as GlobalSearchResponse;

describe('EvidenceAnswerResults', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
      }
      return;
    }
    await act(async () => root.unmount());
    container.remove();
  });

  it('opens each cited exact span through the canonical Source inspector target', async () => {
    const open = vi.fn();
    await act(async () => root.render(<EvidenceAnswerResults response={RESPONSE} locale="en" onOpenEvidence={open} />));
    const citation = [...container.querySelectorAll('button')][0]!;
    await act(async () => citation.click());
    expect(container.textContent).toContain('The grounded answer.');
    expect(open).toHaveBeenCalledWith({ sourceId: 'source-1', evidenceSpanId: 'span-1' });
  });

  it('does not invent an answer when the model abstains', async () => {
    await act(async () =>
      root.render(
        <EvidenceAnswerResults
          response={{
            ...RESPONSE,
            evidenceAnswer: {
              kind: 'ABSTAIN',
              reasonCode: 'INSUFFICIENT_EVIDENCE',
              qualificationId: 'qualification-1',
              bindingDigest: 'b'.repeat(64),
              retrievalMode: 'L1V0N0R0',
              permissionId: 'permission-1',
              permissionGeneration: 1,
            },
          }}
          locale="en"
          onOpenEvidence={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toContain('insufficient');
    expect(container.querySelector('article')).toBeNull();
  });

  it('shows the exact evidence-list degradation reason', async () => {
    await act(async () =>
      root.render(
        <EvidenceAnswerResults
          response={{
            ...RESPONSE,
            evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_EXPIRED' },
          }}
          locale="en"
          onOpenEvidence={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toContain('qualification expired');
  });
});
