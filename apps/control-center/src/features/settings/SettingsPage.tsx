import { useState } from 'react';
import { useNavigate } from 'react-router';
import { routeForId } from '../../app/route-registry';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { PageHeader } from '../../components/PageHeader';
import { translate as t } from '../../i18n';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import type {
  ReduceMotionPreference,
  TextScale,
  ThemePreference,
} from '../../preferences/ui-preferences';
import { useSession } from '../../session/SessionProvider';
import { chooseLocale, restartOnboarding } from '../onboarding/api';
import styles from './settings.module.css';

type CopyState = 'idle' | 'copied' | 'failed';

export default function SettingsPage() {
  const navigate = useNavigate();
  const { session, replaceUserControl } = useSession();
  const { preferences, setThemePreference, setReduceMotion, setTextScale } =
    useUiPreferences();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('settings');
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>('idle');

  if (session === null) return null;

  const runUserControlCommand = async (command: () => ReturnType<typeof chooseLocale>) => {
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
    <div className="page-stack">
      <PageHeader
        eyebrow={route.label[locale]}
        title={route.title[locale]}
        description={t('settingsDescription', locale)}
      />
      {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}

      <section className={styles.languageCard} aria-labelledby="language-heading">
        <div>
          <p className="eyebrow">{t('languageLabel', locale)}</p>
          <h2 id="language-heading">{t('settingsLanguageTitle', locale)}</h2>
          <p>{t('chooseLanguageHint', locale)}</p>
        </div>
        <LanguageSwitch
          locale={locale}
          disabled={busy}
          onSelect={(next) => void runUserControlCommand(() => chooseLocale(next))}
        />
      </section>

      <section className={styles.appearanceCard} aria-labelledby="appearance-heading">
        <p className="eyebrow">UI</p>
        <h2 id="appearance-heading">{t('settingsAppearanceTitle', locale)}</h2>
        <div className={styles.preferenceGrid}>
          <label>
            <span>{t('settingsThemeLabel', locale)}</span>
            <small>{t('settingsThemeDescription', locale)}</small>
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
            <small>{t('settingsMotionDescription', locale)}</small>
            <select
              aria-label={t('settingsMotionLabel', locale)}
              value={preferences.reduceMotion}
              onChange={(event) =>
                setReduceMotion(event.target.value as ReduceMotionPreference)
              }
            >
              <option value="system">{t('settingsMotionSystem', locale)}</option>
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
            </select>
          </label>
        </div>
        <p className={styles.scopeHint}>{t('settingsScopeHint', locale)}</p>
      </section>

      <div className={styles.secondaryGrid}>
        <section aria-labelledby="stable-address-heading">
          <p className="eyebrow">Local</p>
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
          <p className="eyebrow">Setup</p>
          <h2 id="setup-heading">{t('settingsSetupTitle', locale)}</h2>
          <p>{t('settingsSetupDescription', locale)}</p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void (async () => {
                setBusy(true);
                setCommandFailed(false);
                try {
                  const next = await restartOnboarding();
                  navigate('/', { replace: true });
                  replaceUserControl(next);
                } catch {
                  setCommandFailed(true);
                } finally {
                  setBusy(false);
                }
              })()
            }
          >
            {t('homeOnboardingRerun', locale)}
          </button>
        </section>
      </div>
    </div>
  );
}
