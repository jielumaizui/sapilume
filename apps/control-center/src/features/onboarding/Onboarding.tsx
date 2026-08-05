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
import styles from './onboarding.module.css';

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
      <div className={styles.screen}>
        <div className={styles.ambient} aria-hidden="true" />
        <main className={styles.card} data-onboarding-step="bookmark">
          <div className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">S</span>
            <span>Sapilume</span>
          </div>
          <p className={styles.progress}>01 / 02</p>
          <header className={styles.header}>
            <h1>{t('onboardingWelcomeTitle', locale)}</h1>
            <LanguageSwitch
              locale={locale}
              disabled={busy}
              onSelect={(next) => void runCommand(() => chooseLocale(next))}
            />
          </header>
          <div className={styles.suggestions}>
            <p>{STRINGS.bookmarkSuggestionZh.zh}</p>
            <p>{STRINGS.bookmarkSuggestionEn.en}</p>
          </div>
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
      </div>
    );
  }

  return (
    <div className={styles.screen}>
      <div className={styles.ambient} aria-hidden="true" />
      <main className={styles.card} data-onboarding-step="language">
        <div className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">S</span>
          <span>Sapilume</span>
        </div>
        <p className={styles.progress}>02 / 02</p>
        <div className={styles.languageBody}>
          <h1>{t('chooseLanguageTitle', locale)}</h1>
          <LanguageSwitch
            locale={locale}
            disabled={busy}
            onSelect={(next) => void runCommand(() => chooseLocale(next))}
          />
          <p className="hint">{t('chooseLanguageHint', locale)}</p>
          {error}
          <div>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void runCommand(() => completeOnboarding(locale))}
            >
              {t('finishOnboarding', locale)}
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
