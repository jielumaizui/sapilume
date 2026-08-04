import { useEffect, useState } from 'react';
import type {
  OnboardingStep,
  UserControlState,
} from '@sapilume/core/user-control-contract';
import * as api from './api';
import type { SessionInfo } from './api';
import { detectInitialLocale, STRINGS, translate as t, type Locale } from './i18n';

type ActiveOnboardingStep = Exclude<OnboardingStep, 'done'>;

function LanguageSwitch(props: {
  locale: Locale;
  disabled?: boolean;
  onSelect: (locale: Locale) => void;
}) {
  return (
    <div className="language-switch" role="group" aria-label={t('languageLabel', props.locale)}>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'zh' ? 'active' : ''}
        onClick={() => props.onSelect('zh')}
      >
        中文
      </button>
      <button
        type="button"
        disabled={props.disabled}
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
  step: ActiveOnboardingStep;
  onAcknowledgeBookmark: () => Promise<void>;
  onSelectLocale: (locale: Locale) => Promise<void>;
  onFinish: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const { locale } = props;

  const runCommand = async (command: () => Promise<void>) => {
    setBusy(true);
    setCommandFailed(false);
    try {
      await command();
    } catch {
      setCommandFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const goToLanguageStep = () => void runCommand(props.onAcknowledgeBookmark);

  const selectLocale = (next: Locale) => void runCommand(() => props.onSelectLocale(next));

  const finish = () => void runCommand(props.onFinish);

  const error = commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null;

  if (props.step === 'bookmark') {
    return (
      <main className="card">
        <header className="home-header">
          <h1>{t('onboardingWelcomeTitle', locale)}</h1>
          <LanguageSwitch locale={locale} disabled={busy} onSelect={selectLocale} />
        </header>
        {/* The first confirmation always shows both languages at once. */}
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionZh.zh}</p>
        <p className="bookmark-suggestion">{STRINGS.bookmarkSuggestionEn.en}</p>
        {error}
        <button type="button" className="primary" disabled={busy} onClick={goToLanguageStep}>
          {STRINGS.bookmarkContinue.zh} / {STRINGS.bookmarkContinue.en}
        </button>
      </main>
    );
  }

  return (
    <main className="card">
      <h1>{t('chooseLanguageTitle', locale)}</h1>
      <LanguageSwitch locale={locale} disabled={busy} onSelect={selectLocale} />
      <p className="hint">{t('chooseLanguageHint', locale)}</p>
      {error}
      <button type="button" className="primary" disabled={busy} onClick={finish}>
        {t('finishOnboarding', locale)}
      </button>
    </main>
  );
}

function Home(props: {
  locale: Locale;
  address: string;
  onSelectLocale: (locale: Locale) => Promise<void>;
  onRerunOnboarding: () => Promise<void>;
}) {
  const { locale } = props;
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const runCommand = (command: () => Promise<void>) => {
    setBusy(true);
    setCommandFailed(false);
    void command()
      .catch(() => setCommandFailed(true))
      .finally(() => setBusy(false));
  };
  const selectLocale = (next: Locale) => runCommand(() => props.onSelectLocale(next));
  return (
    <main className="card">
      <header className="home-header">
        <h1>{t('appName', locale)}</h1>
        <LanguageSwitch locale={locale} disabled={busy} onSelect={selectLocale} />
      </header>
      {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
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
      <button type="button" disabled={busy} onClick={() => runCommand(props.onRerunOnboarding)}>
        {t('homeOnboardingRerun', locale)}
      </button>
    </main>
  );
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [suggestedLocale] = useState<Locale>(detectInitialLocale);
  const locale = session?.userControl.locale ?? suggestedLocale;

  useEffect(() => {
    api
      .fetchSession()
      .then(setSession)
      .catch(() => setFailed(true));
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const applyUserControl = (userControl: UserControlState): void => {
    setSession((current) => (current === null ? current : { ...current, userControl }));
  };

  const selectLocale = async (next: Locale): Promise<void> => {
    applyUserControl(await api.chooseLocale(next));
  };

  const acknowledgeBookmark = async (): Promise<void> => {
    applyUserControl(await api.acknowledgeBookmark());
  };

  const finishOnboarding = async (): Promise<void> => {
    applyUserControl(await api.completeOnboarding(locale));
  };

  const restartOnboarding = async (): Promise<void> => {
    applyUserControl(await api.restartOnboarding());
  };

  if (failed) {
    return <main className="card">{t('loadFailed', locale)}</main>;
  }
  if (!session) {
    return <main className="card">{t('loading', locale)}</main>;
  }
  if (session.userControl.onboardingStep !== 'done') {
    return (
      <Onboarding
        locale={locale}
        step={session.userControl.onboardingStep}
        onAcknowledgeBookmark={acknowledgeBookmark}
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
      onRerunOnboarding={restartOnboarding}
    />
  );
}
