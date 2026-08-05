import { useEffect, useState } from 'react';
import { BrowserRouter } from 'react-router';
import { AppRouter } from './app/AppRouter';
import { InspectorPanel } from './app/inspector/InspectorPanel';
import { InspectorProvider } from './inspector/InspectorProvider';
import { Onboarding } from './features/onboarding/Onboarding';
import { detectInitialLocale, translate as t, type Locale } from './i18n';
import { UiPreferencesProvider } from './preferences/UiPreferencesProvider';
import { SessionProvider, useSession } from './session/SessionProvider';
import styles from './app/application-gate.module.css';

function Application() {
  const { session, loadState, refresh } = useSession();
  const [suggestedLocale] = useState<Locale>(detectInitialLocale);
  const locale = session?.userControl.locale ?? suggestedLocale;

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  if (loadState === 'failed') {
    return (
      <main className={styles.gate} role="alert">
        <p>{t('loadFailed', locale)}</p>
        <button type="button" onClick={() => void refresh().catch(() => undefined)}>
          {t('routeRetry', locale)}
        </button>
      </main>
    );
  }
  if (loadState === 'loading' || session === null) {
    return <main className={styles.gate}>{t('loading', locale)}</main>;
  }
  if (session.userControl.onboardingStep !== 'done') {
    return (
      <Onboarding
        locale={locale}
        step={session.userControl.onboardingStep}
      />
    );
  }
  return (
    <BrowserRouter>
      <InspectorProvider>
        <AppRouter />
        <InspectorPanel />
      </InspectorProvider>
    </BrowserRouter>
  );
}

export function App() {
  return (
    <UiPreferencesProvider>
      <SessionProvider>
        <Application />
      </SessionProvider>
    </UiPreferencesProvider>
  );
}
