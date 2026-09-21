import { useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { userControlClient } from '../../api/user-control-client';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { PageHeader } from '../../components/PageHeader';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { platformCopy } from '../../i18n/platform-copy';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import type { ReduceMotionPreference, TextScale, ThemePreference } from '../../preferences/ui-preferences';
import { useSession } from '../../session/SessionProvider';
import { ConfigurationCatalogPanel } from './ConfigurationCatalogPanel';
import { DecisionSupportSettings } from './DecisionSupportSettings';
import { ModelRolesPanel } from './ModelRolesPanel';
import { HelpPanel } from '../help/HelpPanel';
import styles from './settings.module.css';

type CopyState = 'idle' | 'copied' | 'failed';

export default function SettingsPage({
  eyebrow,
  title,
  displayTitle,
  onOnboardingRestarted,
}: {
  eyebrow: string;
  title: string;
  displayTitle: string;
  onOnboardingRestarted: () => void;
}) {
  const { session, replaceUserControl } = useSession();
  const { preferences, setThemePreference, setReduceMotion, setTextScale } = useUiPreferences();
  const locale = session?.userControl.locale ?? 'en';
  const [languageBusy, setLanguageBusy] = useState(false);
  const [languageError, setLanguageError] = useState<unknown | null>(null);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState<unknown | null>(null);
  const [copyState, setCopyState] = useState<CopyState>('idle');

  if (session === null) return null;

  const runUserControlCommand = async (command: () => ReturnType<typeof userControlClient.chooseLocale>) => {
    setLanguageBusy(true);
    setLanguageError(null);
    try {
      replaceUserControl(await command());
    } catch (error) {
      setLanguageError(() => error);
    } finally {
      setLanguageBusy(false);
    }
  };

  const copyAddress = async () => {
    setCopyState('idle');
    try {
      await navigator.clipboard.writeText(session.controlCenterAddress);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('settingsDescription', locale)} />
      <section className={styles.languageCard} aria-labelledby="language-heading">
        <div>
          <p className={primitives.eyebrow}>{t('languageLabel', locale)}</p>
          <h2 id="language-heading">{t('settingsLanguageTitle', locale)}</h2>
          <p>{t('chooseLanguageHint', locale)}</p>
        </div>
        <LanguageSwitch locale={locale} disabled={languageBusy} onSelect={(next) => void runUserControlCommand(() => userControlClient.chooseLocale(next))} />
        {languageError === null ? null : <p role="alert">{commandErrorText(languageError, locale)}</p>}
      </section>

      <section className={styles.appearanceCard} aria-labelledby="appearance-heading">
        <p className={primitives.eyebrow}>UI</p>
        <h2 id="appearance-heading">{t('settingsAppearanceTitle', locale)}</h2>
        <div className={styles.preferenceGrid}>
          <label>
            <span>{t('settingsThemeLabel', locale)}</span>
            <small>{platformCopy('settingsThemeDescription', locale, session.platform)}</small>
            <select
              aria-label={t('settingsThemeLabel', locale)}
              value={preferences.themePreference}
              onChange={(event) => setThemePreference(event.target.value as ThemePreference)}
            >
              <option value="system">{t('settingsThemeSystem', locale)}</option>
              <option value="dawn">{t('settingsThemeDawn', locale)}</option>
              <option value="moon">{t('settingsThemeMoon', locale)}</option>
            </select>
          </label>
          <label>
            <span>{t('settingsMotionLabel', locale)}</span>
            <small>{platformCopy('settingsMotionDescription', locale, session.platform)}</small>
            <select
              aria-label={t('settingsMotionLabel', locale)}
              value={preferences.reduceMotion}
              onChange={(event) => setReduceMotion(event.target.value as ReduceMotionPreference)}
            >
              <option value="system">{t('settingsMotionSystem', locale)}</option>
              <option value="full">{t('settingsMotionFull', locale)}</option>
              <option value="reduced">{t('settingsMotionReduced', locale)}</option>
            </select>
          </label>
          <label>
            <span>{t('settingsTextScaleLabel', locale)}</span>
            <small>{t('settingsTextScaleDescription', locale)}</small>
            <select
              aria-label={t('settingsTextScaleLabel', locale)}
              value={preferences.textScale}
              onChange={(event) => setTextScale(event.target.value as TextScale)}
            >
              <option value="100">100%</option>
              <option value="112.5">112.5%</option>
              <option value="125">125%</option>
              <option value="150">150%</option>
              <option value="200">200%</option>
            </select>
          </label>
        </div>
        <p className={styles.scopeHint}>{t('settingsScopeHint', locale)}</p>
      </section>

      <ModelRolesPanel locale={locale} platform={session.platform} />
      <DecisionSupportSettings locale={locale} />
      <ConfigurationCatalogPanel locale={locale} />
      <HelpPanel locale={locale} platform={session.platform.kind} />

      <div className={styles.secondaryGrid}>
        <section aria-labelledby="stable-address-heading">
          <p className={primitives.eyebrow}>{t('settingsLocalEyebrow', locale)}</p>
          <h2 id="stable-address-heading">{t('settingsAddressTitle', locale)}</h2>
          <p>{t('settingsAddressDescription', locale)}</p>
          <code>{session.controlCenterAddress}</code>
          <button type="button" onClick={() => void copyAddress()}>
            {t('settingsCopyAddress', locale)}
          </button>
          {copyState === 'copied' ? <p className={styles.success}>{t('settingsAddressCopied', locale)}</p> : null}
          {copyState === 'failed' ? <p role="alert">{t('settingsAddressCopyFailed', locale)}</p> : null}
        </section>

        <section aria-labelledby="setup-heading">
          <p className={primitives.eyebrow}>{t('settingsSetupEyebrow', locale)}</p>
          <h2 id="setup-heading">{t('settingsSetupTitle', locale)}</h2>
          <p>{t('settingsSetupDescription', locale)}</p>
          <button
            type="button"
            disabled={onboardingBusy}
            onClick={() =>
              void (async () => {
                setOnboardingBusy(true);
                setOnboardingError(null);
                try {
                  const next = await userControlClient.restartOnboarding();
                  onOnboardingRestarted();
                  replaceUserControl(next);
                } catch (error) {
                  setOnboardingError(() => error);
                } finally {
                  setOnboardingBusy(false);
                }
              })()
            }
          >
            {t('homeOnboardingRerun', locale)}
          </button>
          {onboardingError === null ? null : <p role="alert">{commandErrorText(onboardingError, locale)}</p>}
        </section>
      </div>
    </div>
  );
}
