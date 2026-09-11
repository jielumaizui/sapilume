// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InspectorProvider } from '../../inspector/InspectorProvider';
import { ContextEvidenceLinks, type ContextEvidenceItem } from './ContextEvidenceLinks';

const item: ContextEvidenceItem = {
  cognitionId: 'cognition-1',
  cognitiveRevisionId: 'revision-1',
  statement: 'Canonical owner',
  type: 'UserDirective',
  applicabilitySummary: 'global',
  allowedInfluence: ['RETRIEVAL'],
  temporalSummary: '{"kind":"STANDING"}',
  uncertainty: 0,
  provenanceHealth: 'HEALTHY',
  evidenceState: 'PACKAGED',
  evidenceSpans: [
    {
      evidenceSpanId: 'span one',
      sourceRevisionId: 'source-revision-1',
      sourceId: 'source one',
      revisionSeq: 1,
      fragmentOrdinal: 0,
      role: 'DOCUMENT',
      linkRole: 'BASIS',
      linkOrdinal: 0,
      startUtf8Byte: 0,
      endUtf8Byte: 12,
      quoteSha256: 'a'.repeat(64),
      lineStart: 1,
      lineEnd: 1,
    },
  ],
};

function CurrentLocation() {
  const location = useLocation();
  return <output data-location={`${location.pathname}${location.search}`} />;
}

describe('ContextEvidenceLinks', () => {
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

  it('navigates a frozen Context citation to the exact SourceEvidence span', async () => {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/hive']}>
          <InspectorProvider>
            <ContextEvidenceLinks item={item} locale="en" />
            <CurrentLocation />
          </InspectorProvider>
        </MemoryRouter>,
      ),
    );
    await act(async () => container.querySelector('button')?.click());
    expect(container.querySelector('output')?.getAttribute('data-location')).toBe('/sources?inspect=source&sourceId=source+one&evidenceSpanId=span+one');
  });

  it('labels pre-0025 receipts honestly without inventing evidence links', async () => {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/hive']}>
          <InspectorProvider>
            <ContextEvidenceLinks
              item={{
                ...item,
                evidenceState: 'UNAVAILABLE_HISTORICAL',
                evidenceSpans: [],
              }}
              locale="en"
            />
          </InspectorProvider>
        </MemoryRouter>,
      ),
    );
    expect(container.textContent).toContain('Exact evidence was not recorded');
    expect(container.querySelector('button')).toBeNull();
  });
});
