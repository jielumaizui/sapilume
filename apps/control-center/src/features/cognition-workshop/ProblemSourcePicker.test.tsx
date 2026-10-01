// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProblemSourcePicker } from './ProblemSourcePicker';
import type { ProblemSourceRef } from '@sapilume/core/control-center/capability-contract';
const client = vi.hoisted(() => ({ sources: vi.fn(), sourceDetail: vi.fn() }));
vi.mock('../../api/sources-client', () => ({ sourcesClient: client }));
let host: HTMLDivElement;
let root: Root;
const changed = vi.fn();
const detail = (sourceId: string, text: string, nextSpanCursor: string | null = null) => ({
  sourceId,
  spans: [{ sourceRevisionId: `${sourceId}-revision`, evidenceSpanId: `${sourceId}-span`, quote: text }],
  nextSpanCursor,
});
async function render(selected: readonly ProblemSourceRef[] = []) {
  await act(async () => root.render(<ProblemSourcePicker locale="en" selected={selected} onChange={changed} disabled={false} />));
}
async function choose(sourceId: string) {
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = sourceId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
async function click(text: string) {
  await act(async () => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === text);
    expect(button).toBeDefined();
    button!.click();
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  client.sources.mockResolvedValue({
    rows: ['a', 'b'].map((sourceId) => ({ sourceId, displayName: sourceId, lifecycleState: 'ACTIVE' })),
    nextCursor: 'page-2',
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it('keeps the current source when an older aborted detail request still resolves', async () => {
  let release!: (value: ReturnType<typeof detail>) => void;
  client.sourceDetail.mockImplementation((sourceId: string) =>
    sourceId === 'a'
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve(detail('b', 'Current evidence')),
  );
  await render();
  await choose('a');
  await choose('b');
  expect(host.textContent).toContain('Current evidence');
  await act(async () => release(detail('a', 'Obsolete evidence')));
  expect(host.textContent).not.toContain('Obsolete evidence');
  const checkbox = host.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  await act(async () => checkbox.click());
  expect(changed).toHaveBeenLastCalledWith([{ sourceId: 'b', sourceRevisionId: 'b-revision', evidenceSpanId: 'b-span' }]);
});

it('preserves exact selection across evidence and source pages', async () => {
  client.sourceDetail.mockImplementation((_sourceId: string, options: { spanCursor?: string }) =>
    Promise.resolve(detail('a', options.spanCursor === undefined ? 'First evidence' : 'Next evidence', options.spanCursor === undefined ? 'span-2' : null)),
  );
  const selected = [{ sourceId: 'a', sourceRevisionId: 'a-revision', evidenceSpanId: 'a-span' }];
  await render(selected);
  await choose('a');
  await click('Next evidence page');
  expect(host.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked).toBe(true);
  await click('First evidence page');
  expect(host.textContent).toContain('First evidence');
  await click('Next Sources page');
  expect(client.sources).toHaveBeenLastCalledWith({ limit: 20, cursor: 'page-2' }, expect.any(AbortSignal));
  expect(changed).not.toHaveBeenCalled();
  expect(host.textContent).toContain('1 evidence spans selected');
});

it('allows unselecting at the cap while disabling additional evidence', async () => {
  client.sourceDetail.mockResolvedValue(detail('b', 'Additional evidence'));
  const selected = Array.from({ length: 20 }, (_, index) => ({ sourceId: 'a', sourceRevisionId: 'a-revision', evidenceSpanId: `span-${index}` }));
  await render(selected);
  await choose('b');
  expect(host.querySelector<HTMLInputElement>('input[type=checkbox]')!.disabled).toBe(true);
  await click('Clear selected evidence');
  expect(changed).toHaveBeenLastCalledWith([]);
});
