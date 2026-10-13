// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandOutcomeUnknown } from '../../api/transport';
import { AutonomySetupPanel } from './AutonomySetupPanel';

const mocks = vi.hoisted(() => ({ read: vi.fn(), configure: vi.fn(), modelProfilesOverview: vi.fn(), refresh: vi.fn() }));
vi.mock('../../api/autonomy-client', () => ({ autonomyClient: mocks }));
vi.mock('../../api/model-profile-client', () => ({ modelProfileClient: mocks }));
vi.mock('../../session/SessionProvider', () => ({ useSession: () => ({ session: { agents: [], platform: { kind: 'darwin' } }, refresh: mocks.refresh }) }));
vi.mock('./ModelRolesPanel', () => ({ ModelRolesPanel: () => <p>Original model configuration</p> }));
vi.mock('./AutonomySourceScope', () => ({ AutonomySourceScope: () => <p>Original selected material scope</p> }));

const usage = {
  day: '2026-10-02',
  learning: { calls: 0, reservedTokens: 0, actualTokens: 0, computeMs: 0 },
  tasks: { calls: 0, actualTokens: 0, computeMs: 0 },
};
const initial = { mode: 'ARRANGE_ONLY', revision: 0, programmeRevision: 0, envelope: null, effectiveDailyCalls: 0, usage };
describe('one explicit continuous-work setup', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.read.mockResolvedValue(initial);
    mocks.modelProfilesOverview.mockResolvedValue({
      llm: { active: { role: 'LLM', profileId: 'llm-1', generation: 3, modelId: 'model-a', destination: { host: 'provider.example' } } },
      embedding: { active: null },
      reranker: { active: null },
    });
    mocks.configure.mockImplementation(async (input) => ({
      mode: input.mode,
      revision: 1,
      programmeRevision: 1,
      envelope: input.envelope,
      effectiveDailyCalls: 8,
      usage,
    }));
    mocks.refresh.mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const checkbox = (label: string) => {
    const element = [...container.querySelectorAll('label')].find((candidate) => candidate.textContent?.includes(label))?.querySelector('input');
    if (!(element instanceof HTMLInputElement)) throw new Error(`Missing control: ${label}`);
    return element;
  };
  const saveButton = () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save and work within this scope')!;
  const render = async () => act(async () => root.render(<AutonomySetupPanel locale="en" />));

  it('keeps an old arrange-only user and every new model/learning choice disabled until an explicit confirmation', async () => {
    await render();
    expect(container.querySelector('select')?.value).toBe('ARRANGE_ONLY');
    expect(checkbox('LLM ·')).toHaveProperty('checked', false);
    expect(checkbox('Learn and validate')).toHaveProperty('checked', false);
    expect(checkbox('Automatically activate')).toHaveProperty('disabled', true);
    expect(checkbox('Automatically seek evidence')).toHaveProperty('checked', false);
    expect(checkbox('Automatically seek evidence')).toHaveProperty('disabled', true);
    expect(saveButton()).toHaveProperty('disabled', true);
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it('pins the exact current public-search approval only after the user chooses and confirms it', async () => {
    const publicApproval = { authorizationId: 'public-approval-1', generation: 3, allowAdmittedWeb: true, declaredPublicSpanCount: 2 };
    mocks.read.mockResolvedValue({ ...initial, availablePublicSearchAuthorization: publicApproval });
    await render();
    expect(checkbox('Automatically seek evidence')).toHaveProperty('checked', false);
    await act(async () => checkbox('Automatically seek evidence').click());
    expect(mocks.configure).not.toHaveBeenCalled();
    await act(async () => checkbox('I confirm').click());
    await act(async () => saveButton().click());
    expect(mocks.configure).toHaveBeenCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({ publicSearchAuthorization: { authorizationId: publicApproval.authorizationId, generation: 3 } }),
      }),
    );
  });

  it('submits the current CAS revisions and exact active model generation only after the visible scope is confirmed', async () => {
    await render();
    await act(async () => checkbox('LLM ·').click());
    await act(async () => checkbox('Learn and validate').click());
    await act(async () => checkbox('Use qualified').click());
    await act(async () => checkbox('Automatically activate').click());
    await act(async () => checkbox('I confirm').click());
    await act(async () => saveButton().click());
    expect(mocks.configure).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 0,
        expectedProgrammeRevision: 0,
        envelope: expect.objectContaining({
          models: [
            expect.objectContaining({
              role: 'LLM',
              profileId: 'llm-1',
              generation: 3,
              purposes: expect.arrayContaining(['CAPABILITY_BUILD', 'PROBLEM_ANALYSIS']),
            }),
          ],
          automaticActivation: true,
          dailyModelCalls: 8,
          dailyTokens: 40000,
          dailyComputeMs: 60000,
          dailyProactiveQuestions: 1,
        }),
      }),
    );
    expect(container.textContent).toContain('Choices and actual permissions were saved together.');
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(saveButton()).toHaveProperty('disabled', true);
  });

  it('invalidates the confirmation when the user changes a budget, and keeps a failed scope editable without claiming it was saved', async () => {
    await render();
    await act(async () => checkbox('I confirm').click());
    expect(saveButton()).toHaveProperty('disabled', false);
    const calls = container.querySelector('input[type="number"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(calls, '3');
    await act(async () => calls.dispatchEvent(new Event('input', { bubbles: true })));
    expect(saveButton()).toHaveProperty('disabled', true);
    mocks.configure.mockRejectedValue(new Error('stale scope'));
    await act(async () => checkbox('I confirm').click());
    await act(async () => saveButton().click());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Choices and actual permissions were saved together.');
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('shows an initial scope failure without permitting a save and reports missing active models', async () => {
    mocks.read.mockRejectedValue(new Error('Scope unavailable'));
    mocks.modelProfilesOverview.mockResolvedValue({ llm: { active: null }, embedding: { active: null }, reranker: { active: null } });
    await render();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('Waiting for an active model');
    expect(saveButton()).toHaveProperty('disabled', true);
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it('reads committed settings after a lost save without silently regranting the draft', async () => {
    await render();
    await act(async () => checkbox('LLM ·').click());
    await act(async () => checkbox('I confirm').click());
    mocks.configure.mockImplementationOnce(async (input) => {
      mocks.read.mockResolvedValue({ ...initial, revision: 4, programmeRevision: 5, envelope: input.envelope });
      throw new ApiCommandOutcomeUnknown('/api/v1/autonomy', new TypeError('lost after commit'));
    });
    await act(async () => saveButton().click());
    expect(saveButton().disabled).toBe(true);
    await act(async () => [...container.querySelectorAll('button')].find((item) => item.textContent === 'Read current settings')!.click());
    expect(mocks.configure).toHaveBeenCalledTimes(1);
    expect(checkbox('LLM ·').checked).toBe(true);
    expect(checkbox('I confirm').checked).toBe(false);
    await act(async () => checkbox('I confirm').click());
    await act(async () => saveButton().click());
    expect(mocks.configure).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 4, expectedProgrammeRevision: 5 }));
  });

  it('clears automatic activation when learning or validated use is withdrawn and removes a deselected model', async () => {
    await render();
    await act(async () => checkbox('LLM ·').click());
    await act(async () => checkbox('Learn and validate').click());
    await act(async () => checkbox('Use qualified').click());
    await act(async () => checkbox('Automatically activate').click());
    await act(async () => checkbox('Learn and validate').click());
    expect(checkbox('Automatically activate')).toHaveProperty('checked', false);
    await act(async () => checkbox('Learn and validate').click());
    await act(async () => checkbox('Automatically activate').click());
    await act(async () => checkbox('Use qualified').click());
    expect(checkbox('Automatically activate')).toHaveProperty('checked', false);
    await act(async () => checkbox('LLM ·').click());
    await act(async () => checkbox('I confirm').click());
    await act(async () => saveButton().click());
    expect(mocks.configure).toHaveBeenCalledWith(expect.objectContaining({ envelope: expect.objectContaining({ models: [], automaticActivation: false }) }));
  });
});
