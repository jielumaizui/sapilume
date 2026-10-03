// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Onboarding } from './Onboarding';

const mocks = vi.hoisted(() => ({
  chooseLocale: vi.fn(),
  acknowledgeBookmark: vi.fn(),
  completeOnboarding: vi.fn(),
  refresh: vi.fn(),
  replaceUserControl: vi.fn(),
}));
vi.mock('../../api/user-control-client', () => ({ userControlClient: mocks }));
vi.mock('../../session/SessionProvider', () => ({ useSession: () => mocks }));
vi.mock('../portable-archive/PortableRestoreForm', () => ({ PortableRestoreForm: () => <p>Restore an existing archive</p> }));
vi.mock('../settings/AutonomySetupPanel', () => ({ AutonomySetupPanel: () => <p>Explicit continuous-work scope choices</p> }));

describe('onboarding with explicit continuous-work setup', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    mocks.chooseLocale.mockResolvedValue({ locale: 'zh' });
    mocks.acknowledgeBookmark.mockResolvedValue({ onboardingStep: 'language' });
    mocks.completeOnboarding.mockResolvedValue({ onboardingStep: 'done' });
    mocks.refresh.mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = (locale: 'en' | 'zh', step: 'bookmark' | 'language') => act(async () => root.render(<Onboarding locale={locale} step={step} />));
  const click = (label: string) =>
    act(async () => {
      const target = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes(label));
      if (!target) throw new Error(`Missing onboarding control: ${label}`);
      target.click();
    });

  it.each(['en', 'zh'] as const)('keeps bookmark acknowledgement separate from choosing a language (%s)', async (locale) => {
    await render(locale, 'bookmark');
    expect(container.textContent).toContain('Restore an existing archive');
    expect(container.textContent).not.toContain('Explicit continuous-work scope choices');
    await click('中文');
    expect(mocks.chooseLocale).toHaveBeenCalledExactlyOnceWith('zh');
    expect(mocks.replaceUserControl).toHaveBeenLastCalledWith({ locale: 'zh' });
    await click('Got it, continue');
    expect(mocks.acknowledgeBookmark).toHaveBeenCalledOnce();
    expect(mocks.replaceUserControl).toHaveBeenLastCalledWith({ onboardingStep: 'language' });
    expect(mocks.completeOnboarding).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each(['en', 'zh'] as const)('presents the scope setup and only completes after the user continues (%s)', async (locale) => {
    await render(locale, 'language');
    expect(container.textContent).toContain('Explicit continuous-work scope choices');
    expect(mocks.completeOnboarding).not.toHaveBeenCalled();
    await click('English');
    expect(mocks.chooseLocale).toHaveBeenCalledExactlyOnceWith('en');
    await click(locale === 'en' ? 'Finish and open the Control Center' : '完成，进入总控中心');
    expect(mocks.completeOnboarding).toHaveBeenCalledExactlyOnceWith(locale);
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it('disables duplicate completion while pending and recovers from a rejected command', async () => {
    let reject!: (error: Error) => void;
    mocks.completeOnboarding.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    await render('en', 'language');
    await click('Finish and open the Control Center');
    expect([...container.querySelectorAll('button')].every((button) => button.disabled)).toBe(true);
    await act(async () => reject(new Error('Unavailable')));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
    await click('Finish and open the Control Center');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });
});
