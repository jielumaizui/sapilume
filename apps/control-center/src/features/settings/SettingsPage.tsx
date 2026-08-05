import { useState } from 'react';
import { useNavigate } from 'react-router';
import { routeForId } from '../../app/route-registry';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { translate as t } from '../../i18n';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import type {
  ReduceMotionPreference,
  TextScale,
  ThemePreference,
} from '../../preferences/ui-preferences';
import { useSession } from '../../session/SessionProvider';
import { chooseLocale, restartOnboarding } from '../onboarding/api';

export default function SettingsPage() {
  const navigate = useNavigate();
  const { session, replaceUserControl } = useSession();
  const {
    preferences,
    setThemePreference,
    setReduceMotion,
    setTextScale,
  } = useUiPreferences();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('settings');
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);

  if (session === null) {
    return null;
  }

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

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">{route.label[locale]}</p>
          <h1>{route.title[locale]}</h1>
        </div>
      </header>
      {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}

      <section className="surface-card settings-grid" aria-labelledby="language-heading">
        <div>
          <h2 id="language-heading">{t('settingsLanguageTitle', locale)}</h2>
          <p className="hint">{t('chooseLanguageHint', locale)}</p>
        </div>
        <LanguageSwitch
          locale={locale}
          disabled={busy}
          onSelect={(next) => void runUserControlCommand(() => chooseLocale(next))}
        />
      </section>

      <section className="surface-card" aria-labelledby="appearance-heading">
        <h2 id="appearance-heading">{t('settingsAppearanceTitle', locale)}</h2>
        <div className="settings-fields">
          <label>
            <span>{t('settingsThemeLabel', locale)}</span>
            <select
              aria-label={t('settingsThemeLabel', locale)}
              value={preferences.themePreference}
              onChange={(event) =>
                setThemePreference(event.target.value as ThemePreference)
              }
            >
              <option value="system">{t('settingsThemeSystem', locale)}</option>
              <option value="dawn">{t('settingsThemeDawn', locale)}</option>
              <option value="moon">{t('settingsThemeMoon', locale)}</option>
            </select>
          </label>
          <label>
            <span>{t('settingsMotionLabel', locale)}</span>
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
        <p className="hint">{t('settingsScopeHint', locale)}</p>
      </section>

      <section className="surface-card" aria-labelledby="stable-address-heading">
        <h2 id="stable-address-heading">{t('settingsAddressTitle', locale)}</h2>
        <p>
          <code>{session.controlCenterAddress}</code>
        </p>
        <p className="hint">{t('homeAddressHint', locale)}</p>
      </section>

      <section className="surface-card">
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
  );
}
