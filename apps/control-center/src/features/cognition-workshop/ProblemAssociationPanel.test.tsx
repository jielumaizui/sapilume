// @vitest-environment happy-dom

import type { CorrectProblemAssociation, ProblemDetail } from '@sapilume/core/control-center/capability-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiCommandOutcomeUnknown } from '../../api/transport';
import { ProblemAssociationPanel } from './ProblemAssociationPanel';

const client = vi.hoisted(() => ({ list: vi.fn(), correct: vi.fn(), problems: vi.fn(), problem: vi.fn() }));
vi.mock('../../api/problem-association-client', () => ({ problemAssociationClient: client }));
vi.mock('../../api/capability-client', () => ({ capabilityClient: client }));
let root: Root | undefined;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  vi.resetAllMocks();
});
const problem: ProblemDetail = {
  problemId: 'from',
  userId: 'user',
  commandId: 'goal',
  question: 'First goal',
  problemClass: 'GENERAL',
  goalSourceId: 'source',
  goalSourceRevisionId: 'revision',
  goalEvidenceSpanId: 'span',
  revision: 3,
  status: 'OPEN',
  latestEpisodeId: 'episode',
  createdAtMs: 1,
  updatedAtMs: 1,
  sourceRefs: [],
  latestExecution: null,
};

it('preserves the draft and exact unknown correction across closing and reopening before permitting another intent', async () => {
  client.list.mockResolvedValue({ items: [{ episodeId: 'episode', revision: 2, createdAtMs: 1, associationValid: true }], nextCursor: null });
  client.problems.mockResolvedValue({ items: [{ ...problem, problemId: 'to', question: 'Correct goal' }], nextCursor: null });
  client.problem.mockResolvedValue({ ...problem, problemId: 'to', revision: 4 });
  const accepted = new Map<string, CorrectProblemAssociation>();
  let effects = 0;
  client.correct.mockImplementation(async (input: CorrectProblemAssociation) => {
    const before = accepted.get(input.requestId);
    if (before !== undefined) {
      expect(input).toEqual(before);
      return { commandId: input.requestId };
    }
    accepted.set(input.requestId, structuredClone(input));
    effects += 1;
    throw new ApiCommandOutcomeUnknown('/api/v1/problem-episodes/association-corrections', new TypeError('response lost'));
  });
  const onChanged = vi.fn().mockResolvedValue(undefined),
    onLockChange = vi.fn();
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<ProblemAssociationPanel problem={problem} locale="en" onChanged={onChanged} onLockChange={onLockChange} />));
  const details = container.querySelector('details')!;
  const toggle = async (open: boolean) =>
    act(async () => {
      details.open = open;
      details.dispatchEvent(new Event('toggle'));
    });
  expect(container.querySelector('summary')!.textContent).toBe('Correct an episode’s question');
  expect(container.querySelector('fieldset, select, textarea, button')).toBeNull();
  expect(client.list).not.toHaveBeenCalled();
  await toggle(true);
  const selects = container.querySelectorAll('select');
  await act(async () => {
    selects[0]!.value = 'episode';
    selects[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    selects[1]!.value = 'to';
    selects[1]!.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const area = container.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, 'This episode belongs to the second goal.');
    area.dispatchEvent(new Event('input', { bubbles: true }));
    area.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (text: string) => [...container.querySelectorAll('button')].find((item) => item.textContent === text)!;
  await toggle(false);
  expect(container.querySelector('fieldset, select, textarea, button')).toBeNull();
  await toggle(true);
  expect([...container.querySelectorAll('select')].map((select) => select.value)).toEqual(['episode', 'to']);
  expect(container.querySelector('textarea')!.value).toBe('This episode belongs to the second goal.');
  expect(client.correct).not.toHaveBeenCalled();
  await act(async () => button('Confirm association correction').click());
  expect(effects).toBe(1);
  expect(container.querySelector('fieldset')!.disabled).toBe(true);
  await toggle(false);
  expect(container.querySelector('fieldset, select, textarea, button')).toBeNull();
  expect(onLockChange).toHaveBeenLastCalledWith(true);
  // New owner revisions must not be silently substituted into the submitted correction.
  await act(async () =>
    root!.render(<ProblemAssociationPanel problem={{ ...problem, revision: 8 }} locale="en" onChanged={onChanged} onLockChange={onLockChange} />),
  );
  await toggle(true);
  expect(container.querySelector('fieldset')!.disabled).toBe(true);
  expect(container.querySelector('textarea')!.value).toBe('This episode belongs to the second goal.');
  await act(async () => button('Recover previous correction').click());
  expect(effects).toBe(1);
  expect(client.problem).toHaveBeenCalledTimes(1);
  expect(client.correct).toHaveBeenCalledTimes(2);
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(container.querySelector('fieldset')!.disabled).toBe(false);
  expect(container.textContent).toContain('Association corrected; original execution preserved.');
});
