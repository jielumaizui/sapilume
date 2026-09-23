// @vitest-environment happy-dom

import { SourceDetailResponseSchema, SourceLibraryResponseSchema } from '@sapilume/core/control-center/sources-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { sourcesClient } from '../api/sources-client';
import { evolutionText } from '../i18n/evolution';
import { ControlledContextInputPicker } from './ControlledContextInputPicker';

const source = SourceLibraryResponseSchema.parse({
  rows: [
    {
      sourceId: 'conversation',
      sourceKind: 'AGENT_CONVERSATION',
      originAgentId: 'agent',
      latestRevisionId: 'revision',
      latestRevisionSeq: 1,
      latestRevisionKind: 'USER_PROMPT_SUBMITTED',
      displayName: 'Synthetic conversation',
      folderId: null,
      folderPath: null,
      organizationRevision: 1,
      receivedAtMs: 1,
      sourceGeneration: 1,
      lifecycleState: 'ACTIVE',
      evidenceSpanCount: 2,
      referencedOperationCount: 0,
      coverageState: 'PROCESSED',
    },
  ],
  totalCount: 1,
  nextCursor: null,
  exactQuoteReadiness: 'CURRENT',
  readModel: {
    schemaVersion: 1,
    ownerWatermark: 1,
    latestWrittenOwnerWatermark: 1,
    displayCacheGeneration: 1,
    permissionGeneration: 1,
    deletionGeneration: 0,
    readiness: 'CURRENT',
    backlogCount: 0,
    lastErrorCode: null,
  },
});

const detail = SourceDetailResponseSchema.parse({
  sourceId: 'conversation',
  sourceKind: 'AGENT_CONVERSATION',
  sourceGeneration: 1,
  lifecycleState: 'ACTIVE',
  organization: null,
  latestRevision: { sourceRevisionId: 'revision', revisionSeq: 1, revisionKind: 'USER_PROMPT_SUBMITTED', receivedAtMs: 1 },
  representation: null,
  conversation: { agentRegistrationId: 'agent', connectorInstallationId: 'installation', nativeSessionId: 'session' },
  web: null,
  spans: [
    {
      evidenceSpanId: 'user-span',
      sourceRevisionId: 'revision',
      role: 'USER',
      startUtf8Byte: 0,
      endUtf8Byte: 16,
      quoteSha256: 'a'.repeat(64),
      lineStart: 1,
      lineEnd: 1,
      quote: 'Synthetic request',
    },
    {
      evidenceSpanId: 'agent-span',
      sourceRevisionId: 'revision',
      role: 'AGENT_GENERATED',
      startUtf8Byte: 16,
      endUtf8Byte: 32,
      quoteSha256: 'b'.repeat(64),
      lineStart: 2,
      lineEnd: 2,
      quote: 'Synthetic answer',
    },
  ],
  evidenceSpanCount: 2,
  nextSpanCursor: null,
  focusedSpanId: null,
});

afterEach(() => vi.restoreAllMocks());

it('selects only an exact existing USER span for a controlled Context comparison', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const list = vi.spyOn(sourcesClient, 'sources').mockResolvedValue(source);
  const read = vi.spyOn(sourcesClient, 'sourceDetail').mockResolvedValue(detail);
  const onSelect = vi.fn();
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ControlledContextInputPicker busy={false} label={(key) => evolutionText(key, 'en')} onSelect={onSelect} />));
    expect(list).toHaveBeenCalledWith({ sourceKind: 'AGENT_CONVERSATION', limit: 50 }, expect.any(AbortSignal));
    const select = container.querySelector('select');
    if (select === null) throw new Error('Source picker missing');
    await act(async () => {
      select.value = 'conversation';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(read).toHaveBeenCalledWith('conversation', { limit: 100 }, expect.any(AbortSignal));
    const buttons = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'Compare using this message');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.getAttribute('aria-label')).toContain('Synthetic request');
    await act(async () => buttons[0]!.click());
    expect(onSelect).toHaveBeenCalledWith({
      kind: 'CONTROLLED_NEW',
      sourceId: 'conversation',
      sourceRevisionId: 'revision',
      evidenceSpanId: 'user-span',
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('loads bounded source and span pages before choosing a USER span', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const secondSource = { ...source.rows[0]!, sourceId: 'second-conversation', displayName: 'Second conversation' };
  const list = vi
    .spyOn(sourcesClient, 'sources')
    .mockResolvedValueOnce(SourceLibraryResponseSchema.parse({ ...source, nextCursor: 'next-source' }))
    .mockResolvedValueOnce(SourceLibraryResponseSchema.parse({ ...source, rows: [secondSource] }));
  const firstDetail = SourceDetailResponseSchema.parse({
    ...detail,
    sourceId: secondSource.sourceId,
    spans: [detail.spans[1]],
    nextSpanCursor: 'next-span',
  });
  const secondDetail = SourceDetailResponseSchema.parse({
    ...firstDetail,
    spans: [detail.spans[0]],
    nextSpanCursor: null,
  });
  const read = vi.spyOn(sourcesClient, 'sourceDetail').mockResolvedValueOnce(firstDetail).mockResolvedValueOnce(secondDetail);
  const onSelect = vi.fn();
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ControlledContextInputPicker busy={false} label={(key) => evolutionText(key, 'en')} onSelect={onSelect} />));
    await act(async () => {
      const more = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Load more');
      if (more === undefined) throw new Error('Source cursor was not offered');
      more.click();
    });
    expect(list).toHaveBeenLastCalledWith({ sourceKind: 'AGENT_CONVERSATION', limit: 50, cursor: 'next-source' });
    const select = container.querySelector('select');
    if (select === null) throw new Error('Source picker missing');
    expect(select.querySelectorAll('option')).toHaveLength(3);
    await act(async () => {
      select.value = secondSource.sourceId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(read).toHaveBeenNthCalledWith(1, secondSource.sourceId, { limit: 100 }, expect.any(AbortSignal));
    expect(container.textContent).not.toContain('Compare using this message');
    await act(async () => {
      const more = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Load more');
      if (more === undefined) throw new Error('Span cursor was not offered');
      more.click();
    });
    expect(read).toHaveBeenNthCalledWith(2, secondSource.sourceId, { spanCursor: 'next-span', limit: 100 });
    const action = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Compare using this message');
    if (action === undefined) throw new Error('USER span was not offered after paging');
    await act(async () => action.click());
    expect(onSelect).toHaveBeenCalledWith({
      kind: 'CONTROLLED_NEW',
      sourceId: secondSource.sourceId,
      sourceRevisionId: 'revision',
      evidenceSpanId: 'user-span',
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
