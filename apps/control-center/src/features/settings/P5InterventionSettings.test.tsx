// @vitest-environment happy-dom
import type { P5SettingsResponse } from '@sapilume/core/control-center/judgment-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { P5InterventionSettings } from './P5InterventionSettings';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  configure: vi.fn(),
  externalSearchProfile: vi.fn(),
  externalSearchAuthorization: vi.fn(),
  externalSearchPreconditions: vi.fn(),
  saveExternalSearchProfile: vi.fn(),
  approveExternalSearch: vi.fn(),
  revokeExternalSearch: vi.fn(),
  decisionSupportEnvelope: vi.fn(),
  decisionSupportApprovalText: vi.fn(),
  approveDecisionSupportEnvelope: vi.fn(),
  revokeDecisionSupportEnvelope: vi.fn(),
}));
vi.mock('../../api/judgment-client', () => ({ judgmentClient: mocks }));

const initial: P5SettingsResponse = {
  p5Enabled: false,
  p5Revision: 0,
  judgmentStandardFormationEnabled: false,
  judgmentStandardFormationRevision: 0,
  decisionSupportEnabled: false,
  decisionSupportRevision: 0,
  proactiveReviewEnabled: false,
  proactiveReviewRevision: 0,
  automaticSearchEnabled: false,
  automaticSearchRevision: 0,
  disabledReviewKinds: [],
  disabledReviewKindsRevision: 0,
  restoreEpoch: 0,
};

describe('P5InterventionSettings', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.settings.mockResolvedValue(initial);
    mocks.externalSearchProfile.mockResolvedValue(null);
    mocks.decisionSupportEnvelope.mockResolvedValue(null);
    mocks.decisionSupportApprovalText.mockResolvedValue('Exact user approval');
    mocks.externalSearchAuthorization.mockResolvedValue(null);
    mocks.externalSearchPreconditions.mockResolvedValue({
      authorizationGeneration: 0,
      p5Revision: 0,
      automaticSearchRevision: 0,
      profileGeneration: null,
      profileReady: false,
      dataPermissionGeneration: 0,
      deletionGeneration: 0,
      restoreEpoch: 0,
    });
    mocks.configure.mockResolvedValue({ ...initial, p5Enabled: true, p5Revision: 1, decisionSupportEnabled: true, decisionSupportRevision: 1 });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('enables only the P5 master and decision-support key using their current CAS revisions', async () => {
    await act(async () => root.render(<P5InterventionSettings locale="en" />));
    const enable = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Enable decision support');
    if (enable === undefined) throw new Error('missing setting control');
    await act(async () => enable.click());
    expect(mocks.configure).toHaveBeenCalledWith({
      p5Enabled: true,
      judgmentStandardFormationEnabled: false,
      decisionSupportEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      expectedDecisionSupportRevision: 0,
    });
    expect(container.textContent).toContain('Disable decision support');
  });

  it('requires an exact user retype before approving the conservative automation envelope', async () => {
    mocks.settings.mockResolvedValueOnce({ ...initial, p5Enabled: true, p5Revision: 1, decisionSupportEnabled: true, decisionSupportRevision: 1 });
    mocks.approveDecisionSupportEnvelope.mockResolvedValue({ generation: 1, revokedAtMs: null });
    await act(async () => root.render(<P5InterventionSettings locale="en" />));
    const preview = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Preview exact approval text');
    if (preview === undefined) throw new Error('envelope preview control missing');
    await act(async () => preview.click());
    expect(mocks.decisionSupportApprovalText).toHaveBeenCalledWith(
      {
        maxCadence: 'QUIET',
        maxExpressionDepth: 'COMPACT',
        allowAutoActivationWithinEnvelope: false,
        interventionBudgetRevisionRef: 1,
      },
      'en',
    );
    const textarea = container.querySelector('textarea');
    const approve = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Approve this envelope');
    if (textarea === null || approve === undefined) throw new Error('exact approval controls missing');
    expect(approve.disabled).toBe(true);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Exact user approval');
    await act(async () => textarea.dispatchEvent(new Event('input', { bubbles: true })));
    expect(approve.disabled).toBe(false);
    await act(async () => approve.click());
    expect(mocks.approveDecisionSupportEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalText: 'Exact user approval',
        expectedGeneration: 0,
        expectedP5Revision: 1,
        expectedDecisionSupportRevision: 1,
      }),
    );
  });

  it('disables decision support without turning off the existing P5 master or formation setting', async () => {
    const enabled = {
      ...initial,
      p5Enabled: true,
      p5Revision: 1,
      judgmentStandardFormationEnabled: true,
      judgmentStandardFormationRevision: 1,
      decisionSupportEnabled: true,
      decisionSupportRevision: 1,
    };
    mocks.settings.mockResolvedValueOnce(enabled);
    mocks.configure.mockResolvedValueOnce({ ...enabled, decisionSupportEnabled: false, decisionSupportRevision: 2 });
    await act(async () => root.render(<P5InterventionSettings locale="zh" />));
    const disable = [...container.querySelectorAll('button')].find((button) => button.textContent === '关闭判断支持');
    if (disable === undefined) throw new Error('missing disable control');
    await act(async () => disable.click());
    expect(mocks.configure).toHaveBeenCalledWith({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      decisionSupportEnabled: false,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedDecisionSupportRevision: 1,
    });
    expect(container.textContent).toContain('启用判断支持');
  });

  it('keeps the switch disabled and explains a settings read failure', async () => {
    mocks.settings.mockRejectedValueOnce(new Error('synthetic read failure'));
    await act(async () => root.render(<P5InterventionSettings locale="en" />));
    expect(container.querySelector('button')?.disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it('does not paint an enabled switch when the configuration command fails', async () => {
    mocks.configure.mockRejectedValueOnce(new Error('synthetic write failure'));
    await act(async () => root.render(<P5InterventionSettings locale="en" />));
    const enable = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Enable decision support');
    if (enable === undefined) throw new Error('missing setting control');
    await act(async () => enable.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(container.textContent).not.toContain('Disable decision support');
    expect(enable.disabled).toBe(false);
  });

  it('turns off one review kind without disabling decision support or all reviews', async () => {
    const enabled = { ...initial, p5Enabled: true, p5Revision: 1, proactiveReviewEnabled: true, proactiveReviewRevision: 1 };
    mocks.settings.mockResolvedValueOnce(enabled);
    mocks.configure.mockResolvedValueOnce({ ...enabled, disabledReviewKinds: ['CONTESTED'], disabledReviewKindsRevision: 1 });
    await act(async () => root.render(<P5InterventionSettings locale="en" />));
    const checkbox = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][0];
    if (checkbox === undefined) throw new Error('review kind control missing');
    await act(async () => checkbox.click());
    expect(mocks.configure).toHaveBeenCalledWith({
      p5Enabled: true,
      judgmentStandardFormationEnabled: false,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 0,
      disabledReviewKinds: ['CONTESTED'],
      expectedDisabledReviewKindsRevision: 0,
    });
    expect(checkbox.checked).toBe(false);
  });

  it('enables the automatic-search preference without presenting it as permission to send', async () => {
    mocks.configure.mockResolvedValueOnce({ ...initial, p5Enabled: true, p5Revision: 1, automaticSearchEnabled: true, automaticSearchRevision: 1 });
    await act(async () => root.render(<P5InterventionSettings locale="en" />));
    expect(container.textContent).toContain('does not authorize disclosure');
    const enable = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Enable automatic search');
    if (enable === undefined) throw new Error('automatic-search setting control missing');
    await act(async () => enable.click());
    expect(mocks.configure).toHaveBeenCalledWith({
      p5Enabled: true,
      judgmentStandardFormationEnabled: false,
      automaticSearchEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      expectedAutomaticSearchRevision: 0,
    });
    expect(container.textContent).toContain('Disable automatic search');
  });
});
