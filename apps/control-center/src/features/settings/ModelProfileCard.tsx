import { useEffect, useState } from 'react';
import type {
  ConfigurationEntryView,
  LlmModelProfileView,
} from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { controlCenterClient } from '../../api/control-center-client';
import { translate as t } from '../../i18n';
import styles from './settings.module.css';

const MODEL_TIMEOUT_KEY = 'cognition.model.timeout_ms';

/**
 * The F1-04 LLM model card (design §22.3/22.4): the same card surface with a
 * 3px sky semantic bar and a text+icon state badge. The user walks candidate
 * → synthetic smoke → activate; failures render in place; the secret is
 * write-only; a REMOTE profile explains its exact grant requirement. There
 * are deliberately no Embedding/Reranker controls (no real consumer in F1).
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
  const [timeoutEntry, setTimeoutEntry] = useState<ConfigurationEntryView | null>(null);
  const [timeoutDraft, setTimeoutDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const applyProfile = (next: LlmModelProfileView | null) => {
    setProfile(next);
    if (next !== null) {
      setEndpointUrl(next.endpointUrl);
      setModelId(next.modelId);
      setInputBudgetTokens(String(next.inputBudgetTokens));
      setOutputBudgetTokens(String(next.outputBudgetTokens));
      setTimeoutMs(String(next.timeoutMs));
    }
  };

  useEffect(() => {
    void (async () => {
      try {
        applyProfile(await controlCenterClient.llmModelProfile());
        const entries = await controlCenterClient.configurationCatalog();
        const entry = entries.find((candidate) => candidate.key === MODEL_TIMEOUT_KEY) ?? null;
        setTimeoutEntry(entry);
        setTimeoutDraft(entry === null ? '' : String(entry.savedValue ?? entry.effectiveValue));
      } catch (failure) {
        setError(() => failure);
      }
    })();
  }, []);

  const run = async (action: string, operation: () => Promise<void>) => {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      await operation();
    } catch (failure) {
      setError(() => failure);
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run('save', async () => {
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
      applyProfile(next);
      setSecret('');
      setCredentialAction('keep');
      setNotice(t('settingsModelSaved', locale));
    });

  const smoke = () =>
    run('smoke', async () => {
      if (profile === null || profile === undefined) return;
      applyProfile(
        await controlCenterClient.smokeLlmModelProfile({
          profileId: profile.profileId,
          expectedGeneration: profile.generation,
        }),
      );
      setNotice(t('settingsModelSmokePassed', locale));
    });

  const activate = () =>
    run('activate', async () => {
      if (profile === null || profile === undefined) return;
      applyProfile(
        await controlCenterClient.activateLlmModelProfile({
          profileId: profile.profileId,
          expectedGeneration: profile.generation,
        }),
      );
      setNotice(t('settingsModelActivated', locale));
    });

  const grantProcessing = () =>
    run('grant', async () => {
      if (profile === null || profile === undefined) return;
      await controlCenterClient.grantDataUse('COGNITION_MODEL_PROCESSING', {
        processingLocation: profile.processingLocation,
        providerId: profile.profileId,
        profileGeneration: profile.generation,
      });
      applyProfile(await controlCenterClient.llmModelProfile());
      setNotice(t('settingsModelGrantSaved', locale));
    });

  const saveTimeout = () =>
    run('timeout', async () => {
      if (timeoutEntry === null) return;
      const entries = await controlCenterClient.changeConfiguration([
        { key: MODEL_TIMEOUT_KEY, value: Number(timeoutDraft), expectedRevision: timeoutEntry.revision },
      ]);
      const entry = entries.find((candidate) => candidate.key === MODEL_TIMEOUT_KEY) ?? null;
      setTimeoutEntry(entry);
      setNotice(t('settingsModelTimeoutSaved', locale));
    });

  const stateText = (state: LlmModelProfileView['state']): string => {
    if (state === 'verified') return t('settingsModelStateVerified', locale);
    if (state === 'active') return t('settingsModelStateActive', locale);
    return t('settingsModelStateCandidate', locale);
  };
  const stateIcon = (state: LlmModelProfileView['state']): string => {
    if (state === 'verified') return '◐';
    if (state === 'active') return '●';
    return '○';
  };

  return (
    <section
      className={`${styles.languageCard} ${styles.modelRoleCard}`}
      aria-labelledby="model-profile-heading"
    >
      <div className={styles.modelRoleBar} aria-hidden="true" />
      <div>
        <p>{t('settingsModelEyebrow', locale)}</p>
        <h2 id="model-profile-heading">
          <span className={styles.modelRoleName}>LLM</span>{' '}
          <span className={styles.modelRoleTitle}>{t('settingsModelTitle', locale)}</span>
        </h2>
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
              disabled={busy !== null || endpointUrl.trim() === '' || modelId.trim() === ''}
              onClick={() => void save()}
            >
              {t('settingsModelSave', locale)}
            </button>{' '}
            <button
              type="button"
              disabled={
                busy !== null ||
                profile === null ||
                (profile.state !== 'candidate' && profile.state !== 'verified')
              }
              onClick={() => void smoke()}
            >
              {t('settingsModelSmoke', locale)}
            </button>{' '}
            <button
              type="button"
              disabled={busy !== null || profile === null || profile.state !== 'verified'}
              onClick={() => void activate()}
            >
              {t('settingsModelActivate', locale)}
            </button>
            {profile !== null ? (
              <p className={styles.scopeHint} data-testid="model-profile-state">
                <span aria-hidden="true">{stateIcon(profile.state)} </span>
                {t('settingsModelFacts', locale)
                  .replace('{state}', stateText(profile.state))
                  .replace('{location}', profile.processingLocation)
                  .replace('{generation}', String(profile.generation))}
                {profile.verifiedAtMs !== null
                  ? ` · ${t('settingsModelVerifiedAt', locale).replace('{time}', new Date(profile.verifiedAtMs).toLocaleString())}`
                  : ''}
              </p>
            ) : null}
            {profile !== null && profile.processingLocation === 'REMOTE' && profile.state !== 'active' ? (
              <p className={styles.scopeHint} data-testid="model-remote-grant-notice">
                {t('settingsModelRemoteGrantNotice', locale)}
              </p>
            ) : null}
            {profile !== null &&
            profile.processingLocation === 'REMOTE' &&
            profile.state === 'active' &&
            profile.remoteProcessingGranted === false ? (
              <p className={styles.scopeHint} data-testid="model-remote-grant-required">
                {t('settingsModelRemoteGrantRequired', locale)}{' '}
                <button type="button" disabled={busy !== null} onClick={() => void grantProcessing()}>
                  {t('settingsModelGrantAction', locale)}
                </button>
              </p>
            ) : null}
            {profile !== null &&
            profile.processingLocation === 'REMOTE' &&
            profile.state === 'active' &&
            profile.remoteProcessingGranted === true ? (
              <p className={styles.scopeHint} data-testid="model-remote-granted">
                {t('settingsModelRemoteGranted', locale)}
              </p>
            ) : null}
            {profile !== null &&
            profile.processingLocation === 'LOCAL' &&
            profile.state === 'active' &&
            profile.localProcessingGranted === false ? (
              <p className={styles.scopeHint} data-testid="model-local-grant-required">
                {t('settingsModelLocalGrantRequired', locale)}{' '}
                <button type="button" disabled={busy !== null} onClick={() => void grantProcessing()}>
                  {t('settingsModelGrantAction', locale)}
                </button>
              </p>
            ) : null}
            {profile !== null &&
            profile.processingLocation === 'LOCAL' &&
            profile.state === 'active' &&
            profile.localProcessingGranted === true ? (
              <p className={styles.scopeHint} data-testid="model-local-granted">
                {t('settingsModelLocalGranted', locale)}
              </p>
            ) : null}
            {notice !== null ? <p className={styles.success}>{notice}</p> : null}
            {error !== null ? (
              <p role="alert" data-testid="model-profile-error">
                {commandErrorText(error, locale)}
              </p>
            ) : null}
          </div>
          {timeoutEntry !== null ? (
            <label>
              <span>{t('settingsModelTimeoutConfigLabel', locale)}</span>
              <small>
                {t('settingsModelTimeoutConfigMeta', locale)
                  .replace('{min}', String(timeoutEntry.hardMinimum))
                  .replace('{max}', String(timeoutEntry.hardMaximum))
                  .replace('{default}', String(timeoutEntry.defaultValue))
                  .replace('{effective}', String(timeoutEntry.effectiveValue))}
              </small>
              <input
                aria-label={t('settingsModelTimeoutConfigLabel', locale)}
                type="number"
                min={timeoutEntry.hardMinimum}
                max={timeoutEntry.hardMaximum}
                step={1000}
                value={timeoutDraft}
                onChange={(event) => setTimeoutDraft(event.target.value)}
              />
              <button type="button" disabled={busy !== null} onClick={() => void saveTimeout()}>
                {t('settingsModelTimeoutConfigSave', locale)}
              </button>
            </label>
          ) : null}
        </div>
      )}
      <p className={styles.scopeHint}>{t('settingsModelSmokeHint', locale)}</p>
    </section>
  );
}
