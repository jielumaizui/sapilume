import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter } from 'react-router';
import { AppRouter } from './app/AppRouter';
import { InspectorOutlet } from './app/inspector/InspectorOutlet';
import { InspectorProvider } from './inspector/InspectorProvider';
import { detectInitialLocale, translate as t, type Locale } from './i18n';
import { UiPreferencesProvider } from './preferences/UiPreferencesProvider';
import { SessionProvider, useSession } from './session/SessionProvider';
import { sessionIdentity } from './session/session-state';
import styles from './app/application-gate.module.css';
const Onboarding = lazy(async () => ({ default: (await import('./features/onboarding/Onboarding')).Onboarding }));

function Application() {
  const { session, loadState, loadFailure, refresh } = useSession();
  const suggestedLocale: Locale = detectInitialLocale();
  const locale = session?.userControl.locale ?? suggestedLocale;

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  if (loadState === 'failed') {
    const requiresReopen = loadFailure === 'session-reopen-required';
    const message = requiresReopen
      ? t('sessionReopenRequired', locale)
      : loadFailure === 'core-unreachable'
        ? t('loadFailed', locale)
        : t('sessionLoadFailed', locale);
    return (
      <main className={styles.gate} role="alert">
        <p>{message}</p>
        {requiresReopen ? null : (
          <button type="button" onClick={() => void refresh().catch(() => undefined)}>
            {t('routeRetry', locale)}
          </button>
        )}
      </main>
    );
  }
  if (loadState === 'loading' || session === null) {
    return <main className={styles.gate}>{t('loading', locale)}</main>;
  }
  if (session.userControl.onboardingStep !== 'done') {
    return (
      <Suspense fallback={<main className={styles.gate}>{t('loading', locale)}</main>}>
        <Onboarding key={sessionIdentity(session)} locale={locale} step={session.userControl.onboardingStep} />
      </Suspense>
    );
  }
  return (
    <BrowserRouter key={sessionIdentity(session)}>
      <InspectorProvider>
        <AppRouter />
        <InspectorOutlet />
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
