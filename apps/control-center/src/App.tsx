import { useEffect, useState } from 'react';
import * as api from './api';
import type { SessionInfo } from './api';
import { detectInitialLocale, STRINGS, translate as t, type Locale } from './i18n';

function LanguageSwitch(props: { locale: Locale; onSelect: (locale: Locale) => void }) {
  return (
    <div className="language-switch" role="group" aria-label={t('languageLabel', props.locale)}>
      <button
        type="button"
        className={props.locale === 'zh' ? 'active' : ''}
        onClick={() => props.onSelect('zh')}
      >
        中文
      </button>
      <button
        type="button"
        className={props.locale === 'en' ? 'active' : ''}
        onClick={() => props.onSelect('en')}
      >
        English
      </button>
    </div>
  );
}

function Onboarding(props: {
  locale: Locale;
  initialStep: 'bookmark' | 'language';
  onSelectLocale: (locale: Locale) => void;
  onFinish: () => void;
}) {
  const [step, setStep] = useState<'bookmark' | 'language'>(props.initialStep);
  const { locale } = props;

  const goToLanguageStep = () => {
    setStep('language');
    void api.saveOnboardingStep('language').catch(() => undefined);
  };

  if (step === 'bookmark') {
    return (
      <main className="card">
        <header className="home-header">
          <h1>{t('onboardingWelcomeTitle', locale)}</h1>
          <LanguageSwitch locale={locale} onSelect={props.onSelectLocale} />
        </header>
        {/* The first confirmation always shows both languages at once. */}
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionZh.zh}</p>
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionEn.en}</p>
        <button type="button" className="primary" onClick={goToLanguageStep}>
          {t('bookmarkContinue', locale)} / {STRINGS.bookmarkContinue.en}
        </button>
      </main>
    );
  }

  return (
    <main className="card">
      <h1>{t('chooseLanguageTitle', locale)}</h1>
      <LanguageSwitch locale={locale} onSelect={props.onSelectLocale} />
      <p className="hint">{t('chooseLanguageHint', locale)}</p>
      <button type="button" className="primary" onClick={props.onFinish}>
        {t('finishOnboarding', locale)}
      </button>
    </main>
  );
}

function Home(props: {
  locale: Locale;
  address: string;
  onSelectLocale: (locale: Locale) => void;
  onRerunOnboarding: () => void;
}) {
  const { locale } = props;
  return (
    <main className="card">
      <header className="home-header">
        <h1>{t('appName', locale)}</h1>
        <LanguageSwitch locale={locale} onSelect={props.onSelectLocale} />
      </header>
      <section>
        <h2>{t('homeStatusTitle', locale)}</h2>
        <p className="status-healthy">{t('statusHealthy', locale)}</p>
      </section>
      <section>
        <h2>{t('homeAddressTitle', locale)}</h2>
        <p>
          <code>{props.address}</code>
        </p>
        <p className="hint">{t('homeAddressHint', locale)}</p>
      </section>
      <button type="button" onClick={props.onRerunOnboarding}>
        {t('homeOnboardingRerun', locale)}
      </button>
    </main>
  );
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [locale, setLocale] = useState<Locale>(detectInitialLocale);
  const [showOnboarding, setShowOnboarding] = useState(false);

  useEffect(() => {
    api
      .fetchSession()
      .then((info) => {
        setSession(info);
        if (info.preferences.locale !== null) {
          setLocale(info.preferences.locale);
        }
        setShowOnboarding(!info.preferences.onboardingCompleted);
      })
      .catch(() => setFailed(true));
  }, []);

  const selectLocale = (next: Locale) => {
    setLocale(next);
    void api.setLocale(next).catch(() => undefined);
  };

  const finishOnboarding = () => {
    void api.completeOnboarding().catch(() => undefined);
    setShowOnboarding(false);
  };

  if (failed) {
    return <main className="card">{t('loadFailed', locale)}</main>;
  }
  if (!session) {
    return <main className="card">{t('loading', locale)}</main>;
  }
  if (showOnboarding) {
    const savedStep = session.preferences.onboardingStep;
    return (
      <Onboarding
        locale={locale}
        initialStep={savedStep === 'language' ? 'language' : 'bookmark'}
        onSelectLocale={selectLocale}
        onFinish={finishOnboarding}
      />
    );
  }
  return (
    <Home
      locale={locale}
      address={session.controlCenterAddress}
      onSelectLocale={selectLocale}
      onRerunOnboarding={() => setShowOnboarding(true)}
    />
  );
}
