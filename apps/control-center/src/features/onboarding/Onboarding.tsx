import { lazy, Suspense, useState } from 'react';
import type { Locale, OnboardingStep } from '@sapilume/core/user-control-contract';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { userControlClient } from '../../api/user-control-client';
import { commandErrorText } from '../../api/command-error';
import { useSession } from '../../session/SessionProvider';
import { STRINGS, translate as t } from '../../i18n';
import primitives from '../../components/primitives.module.css';
import styles from './onboarding.module.css';

type ActiveOnboardingStep = Exclude<OnboardingStep, 'done'>;

const PortableRestoreForm = lazy(async () => {
  const module = await import('../portable-archive/PortableRestoreForm');
  return { default: module.PortableRestoreForm };
});
const AutonomySetupPanel = lazy(async () => ({ default: (await import('../settings/AutonomySetupPanel')).AutonomySetupPanel }));

export function Onboarding(props: { locale: Locale; step: ActiveOnboardingStep }) {
  const { refresh, replaceUserControl } = useSession();
  const [busy, setBusy] = useState(false);
  const [commandError, setCommandError] = useState<unknown | null>(null);
  const { locale } = props;

  const runCommand = async (command: () => ReturnType<typeof userControlClient.acknowledgeBookmark>, refreshSession = false) => {
    setBusy(true);
    setCommandError(null);
    try {
      const userControl = await command();
      if (refreshSession) await refresh();
      else replaceUserControl(userControl);
    } catch (error) {
      setCommandError(() => error);
    } finally {
      setBusy(false);
    }
  };

  const error = commandError === null ? null : <p role="alert">{commandErrorText(commandError, locale)}</p>;

  if (props.step === 'bookmark') {
    return (
      <div className={styles.screen}>
        <div className={styles.ambient} aria-hidden="true" />
        <main className={styles.card} data-onboarding-step="bookmark">
          <div className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">
              S
            </span>
            <span>Sapilume</span>
          </div>
          <p className={styles.progress}>01 / 02</p>
          <header className={styles.header}>
            <h1>{t('onboardingWelcomeTitle', locale)}</h1>
            <LanguageSwitch locale={locale} disabled={busy} onSelect={(next) => void runCommand(() => userControlClient.chooseLocale(next))} />
          </header>
          <div className={styles.suggestions}>
            <p>{STRINGS.bookmarkSuggestionZh.zh}</p>
            <p>{STRINGS.bookmarkSuggestionEn.en}</p>
          </div>
          {error}
          <button type="button" className="primary" disabled={busy} onClick={() => void runCommand(() => userControlClient.acknowledgeBookmark())}>
            {STRINGS.bookmarkContinue.zh} / {STRINGS.bookmarkContinue.en}
          </button>
          <div className={styles.restoreEntry}>
            <Suspense fallback={<p aria-busy="true">{t('loading', locale)}</p>}>
              <PortableRestoreForm locale={locale} />
            </Suspense>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className={styles.screen}>
      <div className={styles.ambient} aria-hidden="true" />
      <main className={styles.card} data-onboarding-step="language">
        <div className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">
            S
          </span>
          <span>Sapilume</span>
        </div>
        <p className={styles.progress}>02 / 02</p>
        <div className={styles.languageBody}>
          <h1>{t('chooseLanguageTitle', locale)}</h1>
          <LanguageSwitch locale={locale} disabled={busy} onSelect={(next) => void runCommand(() => userControlClient.chooseLocale(next))} />
          <p className={primitives.hint}>{t('chooseLanguageHint', locale)}</p>
          <Suspense fallback={<p aria-busy="true">{t('loading', locale)}</p>}>
            <AutonomySetupPanel locale={locale} />
          </Suspense>
          {error}
          <div>
            <button type="button" className="primary" disabled={busy} onClick={() => void runCommand(() => userControlClient.completeOnboarding(locale), true)}>
              {t('finishOnboarding', locale)}
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
