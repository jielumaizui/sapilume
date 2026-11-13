// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { JudgmentStandardEditor } from './JudgmentStandardEditor';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  configure: vi.fn(),
  create: vi.fn(),
  correct: vi.fn(),
}));

vi.mock('../../api/judgment-client', () => ({ judgmentClient: mocks }));

const disabledSettings = {
  p5Enabled: false,
  p5Revision: 0,
  judgmentStandardFormationEnabled: false,
  judgmentStandardFormationRevision: 0,
  decisionSupportEnabled: false,
  decisionSupportRevision: 0,
  proactiveReviewEnabled: false,
  proactiveReviewRevision: 0,
  disabledReviewKinds: [],
  disabledReviewKindsRevision: 0,
  restoreEpoch: 0,
};
const enabledSettings = {
  p5Enabled: true,
  p5Revision: 1,
  judgmentStandardFormationEnabled: true,
  judgmentStandardFormationRevision: 1,
  decisionSupportEnabled: false,
  decisionSupportRevision: 0,
  proactiveReviewEnabled: false,
  proactiveReviewRevision: 0,
  disabledReviewKinds: [],
  disabledReviewKindsRevision: 0,
  restoreEpoch: 0,
};

describe('JudgmentStandardEditor', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.settings.mockResolvedValue(disabledSettings);
    mocks.configure.mockResolvedValue(enabledSettings);
    mocks.create.mockImplementation((command) =>
      Promise.resolve({
        created: true,
        standard: judgmentStandardFixture({
          normativeText: command.normativeText,
          payload: command.payload,
          temporalValidity: command.temporalValidity,
          materialApplicabilityCovered: command.materialApplicabilityCovered,
          projection: command.materialApplicabilityCovered
            ? { eligibility: 'ELIGIBLE', baseMaturity: 'ESTABLISHED', contested: false, reviewDue: false, reason: 'DIRECT_USER_NORM' }
            : {
                eligibility: 'ELIGIBLE',
                baseMaturity: 'TENTATIVE',
                contested: false,
                reviewDue: false,
                reason: 'MATERIAL_APPLICABILITY_UNCOVERED',
              },
        }),
      }),
    );
    mocks.correct.mockImplementation((_id, command) =>
      Promise.resolve({
        created: true,
        standard: judgmentStandardFixture({
          revisionId: 'cognitive-revision-2',
          revisionNo: 2,
          normativeText: command.normativeText,
          payload: command.payload,
          temporalValidity: command.temporalValidity,
        }),
      }),
    );
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function control<T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(label: string, selector: string): T {
    const owner = [...container.querySelectorAll('label')].find((candidate) => candidate.firstChild?.textContent === label);
    const element = owner?.querySelector<T>(selector);
    if (element === undefined || element === null) throw new Error(`missing ${label}`);
    return element;
  }

  async function change(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
    await act(async () => {
      const prototype =
        element instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : element instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLSelectElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  }

  async function completeDraft() {
    await change(control('Your exact normative wording', 'textarea'), 'Prefer changes that remain reversible.');
    await change(control('Decision domain', 'input'), 'architecture changes');
    await change(control('Situation', 'input'), 'Evidence is incomplete.');
    await change(control('Required cues (one per line)', 'textarea'), 'uncertain evidence');
    await change(control('What to do', 'input'), 'Check the rollback path.');
    await change(control('Evidence requirement', 'input'), 'An independent source challenges the change.');
    await change(control('Scope summary', 'input'), 'Architecture changes with incomplete evidence.');
  }

  it('enables the two P5 gates and saves one complete structured standard', async () => {
    const onSaved = vi.fn();
    await act(async () => root.render(<JudgmentStandardEditor locale="en" onSaved={onSaved} />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Enable judgment standards')));

    const enable = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Enable judgment standards');
    await act(async () => enable?.click());
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Your exact normative wording')));

    await completeDraft();

    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save judgment standard');
    await act(async () => save?.click());
    await act(async () => vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1)));

    expect(mocks.configure).toHaveBeenCalledWith({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        normativeText: 'Prefer changes that remain reversible.',
        materialApplicabilityCovered: false,
        expectedP5Revision: 1,
        expectedJudgmentStandardFormationRevision: 1,
        expectedRestoreEpoch: 0,
        payload: expect.objectContaining({
          trigger: expect.objectContaining({ requiredCues: ['uncertain evidence'] }),
          judgmentMoves: [expect.objectContaining({ prompt: 'Check the rollback path.' })],
          evidenceRequirements: [expect.objectContaining({ acceptableSourceKindIds: ['USER_COMMAND'] })],
        }),
      }),
    );
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ normativeText: 'Prefer changes that remain reversible.' }));
    expect(container.textContent).toContain('Judgment standard saved. Tentative');
  });

  it('uses the structured correction owner and the current revision CAS', async () => {
    mocks.settings.mockResolvedValue(enabledSettings);
    const initial = judgmentStandardFixture();
    await act(async () => root.render(<JudgmentStandardEditor locale="en" initial={initial} />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Revision relation')));

    await change(control('Your exact normative wording', 'textarea'), 'Use the narrower reversible-change rule.');
    await change(control('Revision relation', 'select'), 'NARROWS');
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save new revision');
    await act(async () => save?.click());
    await act(async () => vi.waitFor(() => expect(mocks.correct).toHaveBeenCalledTimes(1)));

    expect(mocks.correct).toHaveBeenCalledWith(
      initial.cognitionId,
      expect.objectContaining({
        expectedRevisionId: initial.revisionId,
        relation: 'NARROWS',
        normativeText: 'Use the narrower reversible-change rule.',
      }),
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('reuses the same command identity when an unchanged submission is retried', async () => {
    mocks.settings.mockResolvedValue(enabledSettings);
    mocks.create.mockRejectedValueOnce(new Error('response unavailable'));
    await act(async () => root.render(<JudgmentStandardEditor locale="en" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Your exact normative wording')));
    await completeDraft();

    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save judgment standard');
    await act(async () => save?.click());
    await act(async () => vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1)));
    await act(async () => save?.click());
    await act(async () => vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2)));

    expect(mocks.create.mock.calls[1]?.[0].commandId).toBe(mocks.create.mock.calls[0]?.[0].commandId);
    expect(mocks.create.mock.calls[0]?.[0].temporalValidity).toEqual({ kind: 'STANDING' });
  });

  it.each([
    { kind: 'STANDING' },
    { kind: 'EFFECTIVE_FROM', effectiveFromMs: 2_000_000_000_001 },
    { kind: 'EXPIRES_AT', expiresAtMs: 2_000_000_000_999 },
    { kind: 'EFFECTIVE_DURING', effectiveFromMs: 2_000_000_000_001, expiresAtMs: 2_000_000_000_999 },
  ] as const)('preserves $kind across consecutive text-only corrections', async (temporalValidity) => {
    mocks.settings.mockResolvedValue(enabledSettings);
    const initial = judgmentStandardFixture({ temporalValidity });
    await act(async () => root.render(<JudgmentStandardEditor locale="en" initial={initial} />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Revision relation')));
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save new revision');

    await change(control('Your exact normative wording', 'textarea'), 'Prefer reversible changes before adoption.');
    await act(async () => save?.click());
    await act(async () => vi.waitFor(() => expect(mocks.correct).toHaveBeenCalledTimes(1)));
    expect(mocks.correct.mock.calls[0]?.[1]).toMatchObject({ expectedRevisionId: initial.revisionId, temporalValidity });

    await change(control('Your exact normative wording', 'textarea'), 'Prefer reversible changes before each adoption.');
    await act(async () => save?.click());
    await act(async () => vi.waitFor(() => expect(mocks.correct).toHaveBeenCalledTimes(2)));
    expect(mocks.correct.mock.calls[1]?.[1]).toMatchObject({ expectedRevisionId: 'cognitive-revision-2', temporalValidity });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('shows a settings read failure instead of presenting an enabled editor', async () => {
    mocks.settings.mockRejectedValue(new Error('settings unavailable'));

    await act(async () => root.render(<JudgmentStandardEditor locale="en" />));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed. Try again')));

    expect(container.textContent).not.toContain('Reading local projection');
    expect(container.textContent).not.toContain('Your exact normative wording');
  });

  it('keeps both gates disabled and reports a rejected enable command', async () => {
    mocks.configure.mockRejectedValue(new Error('settings write failed'));

    await act(async () => root.render(<JudgmentStandardEditor locale="en" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Enable judgment standards')));
    const enable = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Enable judgment standards');
    await act(async () => enable?.click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed. Try again')));

    expect(container.textContent).toContain('Enable judgment standards');
    expect(container.textContent).not.toContain('Your exact normative wording');
  });
});
