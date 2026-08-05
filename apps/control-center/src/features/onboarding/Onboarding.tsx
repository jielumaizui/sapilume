import { useState } from 'react';
import type { Locale, OnboardingStep } from '@sapilume/core/user-control-contract';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { useSession } from '../../session/SessionProvider';
import { STRINGS, translate as t } from '../../i18n';
import {
  acknowledgeBookmark,
  chooseLocale,
  completeOnboarding,
} from './api';

type ActiveOnboardingStep = Exclude<OnboardingStep, 'done'>;

export function Onboarding(props: { locale: Locale; step: ActiveOnboardingStep }) {
  const { replaceUserControl } = useSession();
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const { locale } = props;

  const runCommand = async (command: () => ReturnType<typeof acknowledgeBookmark>) => {
    setBusy(true);
    setCommandFailed(false);
    try {
      replaceUserControl(await command());
    } catch {
      setCommandFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const error = commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null;

  if (props.step === 'bookmark') {
    return (
      <main className="onboarding-card">
        <header className="home-header">
          <h1>{t('onboardingWelcomeTitle', locale)}</h1>
          <LanguageSwitch
            locale={locale}
            disabled={busy}
            onSelect={(next) => void runCommand(() => chooseLocale(next))}
          />
        </header>
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionZh.zh}</p>
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionEn.en}</p>
        {error}
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void runCommand(acknowledgeBookmark)}
        >
          {STRINGS.bookmarkContinue.zh} / {STRINGS.bookmarkContinue.en}
        </button>
      </main>
    );
  }

  return (
    <main className="onboarding-card">
      <h1>{t('chooseLanguageTitle', locale)}</h1>
      <LanguageSwitch
        locale={locale}
        disabled={busy}
        onSelect={(next) => void runCommand(() => chooseLocale(next))}
      />
      <p className="hint">{t('chooseLanguageHint', locale)}</p>
      {error}
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() => void runCommand(() => completeOnboarding(locale))}
      >
        {t('finishOnboarding', locale)}
      </button>
    </main>
  );
}
