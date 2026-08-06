import { useEffect, useState } from 'react';
import type { LlmModelProfileView } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { controlCenterClient } from '../../api/control-center-client';
import { translate as t } from '../../i18n';
import styles from './settings.module.css';

/**
 * The F1-02 LLM candidate card (design §22.3/22.4 subset): create and edit
 * the candidate profile. There is deliberately no smoke or activate action
 * yet (F1-04), and the secret is write-only — the card only ever shows
 * "set / not set" plus the irreversible fingerprint.
 */
export function ModelProfileCard({ locale }: { locale: Locale }) {
  const [profile, setProfile] = useState<LlmModelProfileView | null | undefined>(undefined);
  const [endpointUrl, setEndpointUrl] = useState('');
  const [modelId, setModelId] = useState('');
  const [inputBudgetTokens, setInputBudgetTokens] = useState('4096');
  const [outputBudgetTokens, setOutputBudgetTokens] = useState('1024');
  const [timeoutMs, setTimeoutMs] = useState('30000');
  const [credentialAction, setCredentialAction] = useState<'keep' | 'set' | 'clear'>('keep');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const current = await controlCenterClient.llmModelProfile();
        setProfile(current);
        if (current !== null) {
          setEndpointUrl(current.endpointUrl);
          setModelId(current.modelId);
          setInputBudgetTokens(String(current.inputBudgetTokens));
          setOutputBudgetTokens(String(current.outputBudgetTokens));
          setTimeoutMs(String(current.timeoutMs));
        }
      } catch (failure) {
        setError(() => failure);
      }
    })();
  }, []);

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await controlCenterClient.saveLlmModelProfile({
        profileId: profile?.profileId,
        endpointUrl,
        modelId,
        credential:
          credentialAction === 'set'
            ? { action: 'set', secret }
            : credentialAction === 'clear'
              ? { action: 'clear' }
              : { action: 'keep' },
        inputBudgetTokens: Number(inputBudgetTokens),
        outputBudgetTokens: Number(outputBudgetTokens),
        timeoutMs: Number(timeoutMs),
      });
      setProfile(next);
      setSecret('');
      setCredentialAction('keep');
      setSaved(true);
    } catch (failure) {
      setError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.languageCard} aria-labelledby="model-profile-heading">
      <div>
        <p>{t('settingsModelEyebrow', locale)}</p>
        <h2 id="model-profile-heading">{t('settingsModelTitle', locale)}</h2>
        <p>{t('settingsModelDescription', locale)}</p>
      </div>
      {profile === undefined ? (
        <p>{t('loading', locale)}</p>
      ) : (
        <div className={styles.preferenceGrid}>
          <label>
            <span>{t('settingsModelEndpointLabel', locale)}</span>
            <small>{t('settingsModelEndpointHint', locale)}</small>
            <input
              aria-label={t('settingsModelEndpointLabel', locale)}
              type="text"
              value={endpointUrl}
              placeholder="http://localhost:11434/v1/chat/completions"
              onChange={(event) => setEndpointUrl(event.target.value)}
            />
          </label>
          <label>
            <span>{t('settingsModelIdLabel', locale)}</span>
            <input
              aria-label={t('settingsModelIdLabel', locale)}
              type="text"
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
            />
          </label>
          <label>
            <span>{t('settingsModelCredentialLabel', locale)}</span>
            <small>
              {profile !== null && profile.credentialSet
                ? t('settingsModelCredentialSet', locale).replace(
                    '{fingerprint}',
                    profile.credentialFingerprint ?? '',
                  )
                : t('settingsModelCredentialUnset', locale)}
            </small>
            <select
              aria-label={t('settingsModelCredentialActionLabel', locale)}
              value={credentialAction}
              onChange={(event) =>
                setCredentialAction(event.target.value as 'keep' | 'set' | 'clear')
              }
            >
              <option value="keep">{t('settingsModelCredentialKeep', locale)}</option>
              <option value="set">{t('settingsModelCredentialSetAction', locale)}</option>
              <option value="clear">{t('settingsModelCredentialClear', locale)}</option>
            </select>
          </label>
          {credentialAction === 'set' ? (
            <label>
              <span>{t('settingsModelCredentialSecretLabel', locale)}</span>
              <input
                aria-label={t('settingsModelCredentialSecretLabel', locale)}
                type="password"
                autoComplete="off"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
              />
            </label>
          ) : null}
          <label>
            <span>{t('settingsModelInputBudgetLabel', locale)}</span>
            <input
              aria-label={t('settingsModelInputBudgetLabel', locale)}
              type="number"
              min={1}
              step={1}
              value={inputBudgetTokens}
              onChange={(event) => setInputBudgetTokens(event.target.value)}
            />
          </label>
          <label>
            <span>{t('settingsModelOutputBudgetLabel', locale)}</span>
            <input
              aria-label={t('settingsModelOutputBudgetLabel', locale)}
              type="number"
              min={1}
              step={1}
              value={outputBudgetTokens}
              onChange={(event) => setOutputBudgetTokens(event.target.value)}
            />
          </label>
          <label>
            <span>{t('settingsModelTimeoutLabel', locale)}</span>
            <input
              aria-label={t('settingsModelTimeoutLabel', locale)}
              type="number"
              min={1000}
              max={120000}
              step={1000}
              value={timeoutMs}
              onChange={(event) => setTimeoutMs(event.target.value)}
            />
          </label>
          <div>
            <button
              type="button"
              disabled={busy || endpointUrl.trim() === '' || modelId.trim() === ''}
              onClick={() => void save()}
            >
              {t('settingsModelSave', locale)}
            </button>
            {profile !== null ? (
              <p className={styles.scopeHint}>
                {t('settingsModelFacts', locale)
                  .replace('{location}', profile.processingLocation)
                  .replace('{generation}', String(profile.generation))}
              </p>
            ) : null}
            {saved ? <p className={styles.success}>{t('settingsModelSaved', locale)}</p> : null}
            {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
          </div>
        </div>
      )}
      <p className={styles.scopeHint}>{t('settingsModelSmokeHint', locale)}</p>
    </section>
  );
}
