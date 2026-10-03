// @vitest-environment happy-dom
import type { AutonomyEnvelope } from '@sapilume/core/control-center/autonomy-contract';
import type { SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sourcesClient } from '../../api/sources-client';
import { sessionFixture } from '../../test-support/session-fixture';
import { AutonomySourceScope } from './AutonomySourceScope';

const row: SourceLibraryResponse['rows'][number] = {
  sourceId: 'material-1',
  sourceKind: 'FILE',
  originAgentId: null,
  latestRevisionId: 'revision-1',
  latestRevisionSeq: 1,
  latestRevisionKind: 'INITIAL',
  displayName: 'Selected material',
  folderId: null,
  folderPath: null,
  organizationRevision: 1,
  receivedAtMs: 1,
  sourceGeneration: 1,
  lifecycleState: 'ACTIVE',
  evidenceSpanCount: 1,
  referencedOperationCount: 0,
  coverageState: 'PROCESSED',
};
const page: SourceLibraryResponse = {
  rows: [row, { ...row, sourceId: 'removed', lifecycleState: 'CONTENT_REMOVED' }],
  totalCount: 2,
  nextCursor: 'next-page',
  exactQuoteReadiness: 'CURRENT',
  readModel: sessionFixture().readModels.sources,
};
function Scope({ locale, initial, disabled = false }: { locale: 'en' | 'zh'; initial: AutonomyEnvelope['sourceScope']; disabled?: boolean }) {
  const [value, setValue] = useState(initial);
  return <AutonomySourceScope locale={locale} value={value} onChange={setValue} disabled={disabled} />;
}
describe('explicit autonomy material scope', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  const render = (locale: 'en' | 'zh', initial: AutonomyEnvelope['sourceScope'], disabled = false) =>
    act(async () => root.render(<Scope locale={locale} initial={initial} disabled={disabled} />));
  const click = (element: HTMLElement) => act(async () => element.click());

  it.each(['en', 'zh'] as const)('selects only active Sources, pages without losing selection and switches scope explicitly (%s)', async (locale) => {
    const read = vi
      .spyOn(sourcesClient, 'sources')
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, rows: [{ ...row, sourceId: 'material-2', displayName: null }], nextCursor: null })
      .mockResolvedValue(page);
    await render(locale, { kind: 'SOURCE_SET', sourceIds: [] });
    expect(read).toHaveBeenCalledWith({ limit: 20, cursor: undefined }, expect.any(AbortSignal));
    expect(container.querySelectorAll('input')).toHaveLength(2);
    await click(container.querySelectorAll<HTMLInputElement>('input')[1]!);
    expect(container.textContent).toContain(locale === 'en' ? '1 Sources selected' : '已选 1 个来源');
    await click(container.querySelectorAll('button')[1]!);
    expect(read).toHaveBeenLastCalledWith({ limit: 20, cursor: 'next-page' }, expect.any(AbortSignal));
    expect(container.textContent).toContain('FILE');
    expect(container.querySelectorAll('button')[1]).toHaveProperty('disabled', true);
    await click(container.querySelectorAll('button')[0]!);
    expect(container.querySelectorAll('input')[1]).toHaveProperty('checked', true);
    await click(container.querySelector<HTMLInputElement>('input')!);
    expect(container.querySelectorAll('input')).toHaveLength(1);
    await click(container.querySelector<HTMLInputElement>('input')!);
    expect(container.textContent).toContain(locale === 'en' ? '0 Sources selected' : '已选 0 个来源');
  });

  it('permits removing an existing selection at the 128-Source limit and disables additional selections', async () => {
    vi.spyOn(sourcesClient, 'sources').mockResolvedValue({ ...page, rows: [row, { ...row, sourceId: 'extra' }] });
    await render('en', { kind: 'SOURCE_SET', sourceIds: [row.sourceId, ...Array.from({ length: 127 }, (_, i) => `selected-${i}`)] });
    expect(container.querySelectorAll('input')[1]).toHaveProperty('disabled', false);
    expect(container.querySelectorAll('input')[2]).toHaveProperty('disabled', true);
    await click(container.querySelectorAll<HTMLInputElement>('input')[1]!);
    expect(container.querySelectorAll('input')[2]).toHaveProperty('disabled', false);
  });

  it('keeps all-current scope and a disabled form from reading or changing selections', async () => {
    const read = vi.spyOn(sourcesClient, 'sources');
    await render('en', { kind: 'ALL_CURRENT_AND_FUTURE' }, true);
    expect(read).not.toHaveBeenCalled();
    expect(container.querySelector('fieldset')).toHaveProperty('disabled', true);
  });

  it('aborts a pending Source read when scope changes and ignores its late failure', async () => {
    let reject!: (error: Error) => void;
    const read = vi.spyOn(sourcesClient, 'sources').mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    await render('en', { kind: 'SOURCE_SET', sourceIds: [] });
    const signal = read.mock.calls[0]![1]!;
    await click(container.querySelector<HTMLInputElement>('input')!);
    expect(signal.aborted).toBe(true);
    await act(async () => reject(new Error('Obsolete read')));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(['en', 'zh'] as const)('retries a failed material read without changing the scope (%s)', async (locale) => {
    vi.spyOn(sourcesClient, 'sources').mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(page);
    await render(locale, { kind: 'SOURCE_SET', sourceIds: [] });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const retry = [...container.querySelectorAll('button')].find((button) => button.textContent === (locale === 'zh' ? '重试材料列表' : 'Retry materials'));
    expect(retry).toBeDefined();
    await click(retry!);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input')!.checked).toBe(false);
    expect(container.textContent).toContain('Selected material');
  });

  it('ignores a late Source page after the pending scope is retired', async () => {
    let resolve!: (value: SourceLibraryResponse) => void;
    vi.spyOn(sourcesClient, 'sources')
      .mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce({ ...page, rows: [], nextCursor: null });
    await render('en', { kind: 'SOURCE_SET', sourceIds: [] });
    await click(container.querySelector<HTMLInputElement>('input')!);
    await click(container.querySelector<HTMLInputElement>('input')!);
    await act(async () => resolve(page));
    expect(container.textContent).not.toContain('Selected material');
    expect(container.querySelectorAll('input')).toHaveLength(1);
    expect(container.querySelectorAll('button')[1]).toHaveProperty('disabled', true);
  });
});
