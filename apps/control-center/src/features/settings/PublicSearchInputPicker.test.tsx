// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublicSearchInputPicker } from './PublicSearchInputPicker';

const mocks = vi.hoisted(() => ({ sources: vi.fn(), sourceDetail: vi.fn(), change: vi.fn() }));
vi.mock('../../api/sources-client', () => ({ sourcesClient: mocks }));
const quote = 'Release cadence is public information.';
const coordinates = { evidenceSpanId: 'span-1', sourceRevisionId: 'revision-1', quoteSha256: 'a'.repeat(64) };

describe('explicit public passage selection', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.sources.mockResolvedValue({
      rows: [{ sourceId: 'source-1', displayName: 'Release notes', sourceKind: 'FILE', lifecycleState: 'ACTIVE' }],
      nextCursor: null,
    });
    mocks.sourceDetail.mockResolvedValue({ lifecycleState: 'ACTIVE', spans: [{ ...coordinates, quote }], nextSpanCursor: 'next-spans' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = async () => act(async () => root.render(<PublicSearchInputPicker locale="en" value={[]} onChange={mocks.change} />));
  const select = async () => {
    const control = container.querySelector('select')!;
    control.value = 'source-1';
    await act(async () => control.dispatchEvent(new Event('change', { bubbles: true })));
  };

  it('shows exact text before disclosure and submits only its immutable coordinates after selection', async () => {
    await render();
    expect(mocks.sourceDetail).not.toHaveBeenCalled();
    expect(mocks.change).not.toHaveBeenCalled();
    await select();
    expect(container.textContent).toContain(quote);
    expect(container.querySelector('input')).toHaveProperty('checked', false);
    await act(async () => container.querySelector<HTMLInputElement>('input')!.click());
    expect(mocks.change).toHaveBeenCalledWith([coordinates]);
    expect(mocks.change.mock.calls[0]?.[0][0]).not.toHaveProperty('quote');
  });

  it('pages through the existing Source detail API without expanding a selection', async () => {
    await render();
    await select();
    const next = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Next passage page')!;
    await act(async () => next.click());
    expect(mocks.sourceDetail).toHaveBeenLastCalledWith('source-1', { limit: 20, spanCursor: 'next-spans' }, expect.any(AbortSignal));
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it('does not offer deleted or unavailable Source text for public selection', async () => {
    mocks.sourceDetail.mockResolvedValue({ lifecycleState: 'DELETE_PENDING', spans: [{ ...coordinates, quote }], nextSpanCursor: null });
    await render();
    await select();
    expect(container.querySelector('input')).toBeNull();
    expect(container.textContent).not.toContain(quote);
    expect(mocks.change).not.toHaveBeenCalled();
  });
});
