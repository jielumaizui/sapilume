import { useEffect, useState } from 'react';
import type {
  ModelProfileView,
  VectorIndexStatusResponse,
} from '@sapilume/core/control-center/user-control-contract';
import {
  RERANKER_CANDIDATE_LIMIT_MAX,
  type Locale,
  type ModelRole,
} from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { userControlClient } from '../../api/user-control-client';
import { translate as t } from '../../i18n';
import type { StringKey } from '../../i18n';
import {
  editModelProfileDraft,
  modelProfileEditor,
  refreshModelProfileEditor,
  type ModelProfileDraft,
} from './model-profile-editor';
import styles from './settings.module.css';

const MODEL_ROLE_COPY = {
  LLM: {
    title: 'settingsModelTitle', description: 'settingsModelDescription',
    endpointHint: 'settingsModelEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/chat/completions',
  },
  EMBEDDING: {
    title: 'settingsEmbeddingTitle', description: 'settingsEmbeddingDescription',
    endpointHint: 'settingsEmbeddingEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/embeddings',
  },
  RERANKER: {
    title: 'settingsRerankerTitle', description: 'settingsRerankerDescription',
    endpointHint: 'settingsRerankerEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/rerank',
  },
} satisfies Record<ModelRole, {
  title: StringKey;
  description: StringKey;
  endpointHint: StringKey;
  endpointPlaceholder: string;
}>;

/**
 * Functional remote model role card: the shared surface with a 3px
 * sky semantic bar and a text+icon state badge. The user walks candidate →
 * synthetic smoke → activate; failures render in place; the secret is
 * write-only; an active profile explains its exact remote grant requirement
 * and the frozen destination. Embedding also exposes its explicit local
 * generation rebuild.
 */
export function ModelProfileCard({
  locale,
  role,
  initialProfile,
}: {
  locale: Locale;
  role: ModelRole;
  initialProfile: ModelProfileView | null;
}) {
  const [editor, setEditor] = useState(() => modelProfileEditor(initialProfile, role));
  const [vectorStatus, setVectorStatus] = useState<VectorIndexStatusResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { profile, draft } = editor;

  useEffect(() => {
    setEditor((current) => refreshModelProfileEditor(current, initialProfile, role));
  }, [initialProfile, role]);

  useEffect(() => {
    if (role !== 'EMBEDDING') return;
    void userControlClient.vectorIndexStatus().then(setVectorStatus).catch((failure) => {
      setError(() => failure);
    });
  }, [role, initialProfile]);

  useEffect(() => {
    if (role !== 'EMBEDDING' || vectorStatus?.readiness !== 'BUILDING') return;
    const timer = window.setTimeout(() => {
      void userControlClient.vectorIndexStatus().then(setVectorStatus).catch((failure) => {
        setError(() => failure);
      });
    }, 1_000);
    return () => window.clearTimeout(timer);
  }, [role, vectorStatus]);

  const edit = <K extends keyof ModelProfileDraft>(key: K, value: ModelProfileDraft[K]) => {
    setEditor((current) => editModelProfileDraft(current, key, value));
  };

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
      const credential:
        | { action: 'keep' }
        | { action: 'set'; secret: string }
        | { action: 'clear' } = draft.credentialAction === 'set'
          ? { action: 'set', secret: draft.secret }
          : draft.credentialAction === 'clear'
            ? { action: 'clear' }
            : { action: 'keep' };
      const common = {
        profileId: profile?.profileId,
        expectedGeneration: profile?.generation,
        endpointUrl: draft.endpointUrl,
        modelId: draft.modelId,
        credential,
        timeoutMs: Number(draft.timeoutMs),
      };
      const next = role === 'LLM'
        ? await userControlClient.saveModelProfile({
            role,
            ...common,
            inputBudgetTokens: Number(draft.inputBudgetTokens),
            outputBudgetTokens: Number(draft.outputBudgetTokens),
          })
        : role === 'EMBEDDING'
          ? await userControlClient.saveModelProfile({
            role,
            ...common,
            dimension: Number(draft.dimension),
          })
          : await userControlClient.saveModelProfile({
            role,
            ...common,
            candidateLimit: Number(draft.candidateLimit),
          });
      setEditor(modelProfileEditor(next, role));
      setNotice(t('settingsModelSaved', locale));
    });

  const smoke = () =>
    run('smoke', async () => {
      if (profile === null) return;
      setEditor(
        modelProfileEditor(
          await userControlClient.smokeModelProfile(role, {
            profileId: profile.profileId,
            expectedGeneration: profile.generation,
          }),
          role,
        ),
      );
      setNotice(t('settingsModelSmokePassed', locale));
    });

  const activate = () =>
    run('activate', async () => {
      if (profile === null) return;
      setEditor(
        modelProfileEditor(
          await userControlClient.activateModelProfile(role, {
            profileId: profile.profileId,
            expectedGeneration: profile.generation,
          }),
          role,
        ),
      );
      setNotice(t('settingsModelActivated', locale));
    });

  const grantProcessing = (purpose:
    | 'COGNITION_INTERPRETATION'
    | 'EMBEDDING_INDEX'
    | 'EMBEDDING_QUERY'
    | 'RERANK') =>
    run(`grant-${purpose}`, async () => {
      if (profile === null) return;
      const common = {
        processingLocation: 'REMOTE',
        providerId: profile.profileId,
        profileGeneration: profile.generation,
        destinationFingerprint: profile.destinationFingerprint,
      } as const;
      const processingScope = purpose === 'COGNITION_INTERPRETATION'
        ? { modelRole: 'LLM' as const, modelPurpose: purpose }
        : purpose === 'RERANK'
          ? { modelRole: 'RERANKER' as const, modelPurpose: purpose }
          : { modelRole: 'EMBEDDING' as const, modelPurpose: purpose };
      if (processingScope.modelRole !== role) throw new Error('model purpose does not belong to this role');
      await dataLifecycleClient.grantDataUse('MODEL_PROCESSING', {
        ...common,
        ...processingScope,
      });
      const refreshed = await userControlClient.modelProfile(role);
      setEditor(modelProfileEditor(refreshed, role));
      if (role === 'EMBEDDING') {
        setVectorStatus(await userControlClient.vectorIndexStatus());
      }
      setNotice(t('settingsModelGrantSaved', locale));
    });

  const rebuildVectors = () =>
    run('rebuild', async () => {
      const status = await userControlClient.rebuildVectorIndex();
      setVectorStatus(status);
      setNotice(status.readiness === 'CURRENT'
        ? t('settingsEmbeddingRebuildCompleted', locale)
        : t('settingsEmbeddingRebuildStarted', locale));
    });

  const stateText = (state: ModelProfileView['state']): string => {
    if (state === 'verified') return t('settingsModelStateVerified', locale);
    if (state === 'active') return t('settingsModelStateActive', locale);
    return t('settingsModelStateCandidate', locale);
  };
  const stateIcon = (state: ModelProfileView['state']): string => {
    if (state === 'verified') return '◐';
    if (state === 'active') return '●';
    return '○';
  };
  const interpretationGranted = profile?.remoteProcessingGrants?.includes('COGNITION_INTERPRETATION') ?? false;
  const embeddingIndexGranted = profile?.remoteProcessingGrants?.includes('EMBEDDING_INDEX') ?? false;
  const embeddingQueryGranted = profile?.remoteProcessingGrants?.includes('EMBEDDING_QUERY') ?? false;
  const rerankGranted = profile?.remoteProcessingGrants?.includes('RERANK') ?? false;
  const allPurposesGranted = role === 'LLM'
    ? interpretationGranted
    : role === 'EMBEDDING'
      ? embeddingIndexGranted && embeddingQueryGranted
      : rerankGranted;
  const copy = MODEL_ROLE_COPY[role];

  return (
    <section
      className={`${styles.languageCard} ${styles.modelRoleCard}`}
      aria-labelledby={`model-profile-heading-${role.toLowerCase()}`}
      data-testid={`model-profile-${role.toLowerCase()}`}
    >
      <div className={styles.modelRoleBar} aria-hidden="true" />
      <div>
        <p>{t('settingsModelEyebrow', locale)}</p>
        <h2 id={`model-profile-heading-${role.toLowerCase()}`}>
          <span className={styles.modelRoleName}>{role}</span>{' '}
          <span className={styles.modelRoleTitle}>
            {t(copy.title, locale)}
          </span>
        </h2>
        <p>{t(copy.description, locale)}</p>
      </div>
      <div className={styles.preferenceGrid}>
        <label>
            <span>{t('settingsModelEndpointLabel', locale)}</span>
            <small>{t(
              copy.endpointHint,
              locale,
            )}</small>
            <input
              aria-label={t('settingsModelEndpointLabel', locale)}
              type="text"
              value={draft.endpointUrl}
              placeholder={copy.endpointPlaceholder}
              onChange={(event) => edit('endpointUrl', event.target.value)}
            />
        </label>
        <label>
            <span>{t('settingsModelIdLabel', locale)}</span>
            <input
              aria-label={t('settingsModelIdLabel', locale)}
              type="text"
              value={draft.modelId}
              onChange={(event) => edit('modelId', event.target.value)}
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
              value={draft.credentialAction}
              onChange={(event) =>
                edit('credentialAction', event.target.value as 'keep' | 'set' | 'clear')
              }
            >
              <option value="keep">{t('settingsModelCredentialKeep', locale)}</option>
              <option value="set">{t('settingsModelCredentialSetAction', locale)}</option>
              <option value="clear">{t('settingsModelCredentialClear', locale)}</option>
            </select>
        </label>
        {draft.credentialAction === 'set' ? (
            <label>
              <span>{t('settingsModelCredentialSecretLabel', locale)}</span>
              <input
                aria-label={t('settingsModelCredentialSecretLabel', locale)}
                type="password"
                autoComplete="off"
                value={draft.secret}
                onChange={(event) => edit('secret', event.target.value)}
              />
            </label>
        ) : null}
        {role === 'LLM' ? <><label>
            <span>{t('settingsModelInputBudgetLabel', locale)}</span>
            <input
              aria-label={t('settingsModelInputBudgetLabel', locale)}
              type="number"
              min={1}
              step={1}
              value={draft.inputBudgetTokens}
              onChange={(event) => edit('inputBudgetTokens', event.target.value)}
            />
        </label>
        <label>
            <span>{t('settingsModelOutputBudgetLabel', locale)}</span>
            <input
              aria-label={t('settingsModelOutputBudgetLabel', locale)}
              type="number"
              min={1}
              step={1}
              value={draft.outputBudgetTokens}
              onChange={(event) => edit('outputBudgetTokens', event.target.value)}
            />
        </label>
        </> : role === 'EMBEDDING' ? (
          <label>
            <span>{t('settingsEmbeddingDimensionLabel', locale)}</span>
            <input
              aria-label={t('settingsEmbeddingDimensionLabel', locale)}
              type="number"
              min={1}
              max={16384}
              step={1}
              value={draft.dimension}
              onChange={(event) => edit('dimension', event.target.value)}
            />
          </label>
        ) : (
          <label>
            <span>{t('settingsRerankerCandidateLimitLabel', locale)}</span>
            <input
              aria-label={t('settingsRerankerCandidateLimitLabel', locale)}
              type="number"
              min={1}
              max={RERANKER_CANDIDATE_LIMIT_MAX}
              step={1}
              value={draft.candidateLimit}
              onChange={(event) => edit('candidateLimit', event.target.value)}
            />
          </label>
        )}
        <label>
            <span>{t('settingsModelTimeoutLabel', locale)}</span>
            <input
              aria-label={t('settingsModelTimeoutLabel', locale)}
              type="number"
              min={1000}
              max={120000}
              step={1000}
              value={draft.timeoutMs}
              onChange={(event) => edit('timeoutMs', event.target.value)}
            />
        </label>
        <div>
            <button
              type="button"
              disabled={
                busy !== null || draft.endpointUrl.trim() === '' || draft.modelId.trim() === ''
              }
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
                  .replace('{destination}', `${profile.destination.host}:${profile.destination.port}`)
                  .replace('{generation}', String(profile.generation))}
                {profile.verifiedAtMs !== null
                  ? ` · ${t('settingsModelVerifiedAt', locale).replace('{time}', new Date(profile.verifiedAtMs).toLocaleString())}`
                  : ''}
              </p>
            ) : null}
            {profile !== null && profile.state !== 'active' ? (
              <p className={styles.scopeHint} data-testid="model-remote-grant-notice">
                {t('settingsModelRemoteGrantNotice', locale)}
              </p>
            ) : null}
            {profile !== null &&
            profile.state === 'active' &&
            role === 'LLM' && !interpretationGranted ? (
              <p className={styles.scopeHint} data-testid="model-remote-grant-required">
                {t('settingsModelRemoteGrantRequired', locale)}{' '}
                <button type="button" disabled={busy !== null} onClick={() => void grantProcessing('COGNITION_INTERPRETATION')}>
                  {t('settingsModelGrantAction', locale)}
                </button>
              </p>
            ) : null}
            {role === 'EMBEDDING' &&
            profile !== null &&
            profile.state === 'active' &&
            !embeddingIndexGranted ? (
              <p className={styles.scopeHint} data-testid="embedding-index-grant-required">
                {t('settingsEmbeddingIndexGrantRequired', locale)}{' '}
                <button type="button" disabled={busy !== null} onClick={() => void grantProcessing('EMBEDDING_INDEX')}>
                  {t('settingsEmbeddingIndexGrantAction', locale)}
                </button>
              </p>
            ) : null}
            {role === 'RERANKER' &&
            profile !== null &&
            profile.state === 'active' &&
            !rerankGranted ? (
              <p className={styles.scopeHint} data-testid="reranker-grant-required">
                {t('settingsRerankerGrantRequired', locale)}{' '}
                <button type="button" disabled={busy !== null} onClick={() => void grantProcessing('RERANK')}>
                  {t('settingsRerankerGrantAction', locale)}
                </button>
              </p>
            ) : null}
            {role === 'EMBEDDING' &&
            profile !== null &&
            profile.state === 'active' &&
            !embeddingQueryGranted ? (
              <p className={styles.scopeHint} data-testid="embedding-query-grant-required">
                {t('settingsEmbeddingQueryGrantRequired', locale)}{' '}
                <button type="button" disabled={busy !== null} onClick={() => void grantProcessing('EMBEDDING_QUERY')}>
                  {t('settingsEmbeddingQueryGrantAction', locale)}
                </button>
              </p>
            ) : null}
            {role === 'EMBEDDING' &&
            profile !== null &&
            profile.state === 'active' &&
            embeddingIndexGranted ? (
              <p className={styles.scopeHint} data-testid="vector-index-status">
                {t('settingsEmbeddingVectorLabel', locale)}
                {vectorStatus?.readiness ?? 'UNAVAILABLE'}
                {vectorStatus?.failed === null || vectorStatus?.failed === undefined
                  ? ' '
                  : ` · ${t('settingsEmbeddingVectorFailure', locale).replace(
                      '{code}',
                      vectorStatus.failed.lastErrorCode ?? 'UNKNOWN',
                    )} `}
                <button type="button" disabled={busy !== null} onClick={() => void rebuildVectors()}>
                  {t('settingsEmbeddingRebuild', locale)}
                </button>
              </p>
            ) : null}
            {profile !== null &&
            profile.state === 'active' &&
            allPurposesGranted ? (
              <p className={styles.scopeHint} data-testid="model-remote-granted">
                {t('settingsModelRemoteGranted', locale)}
              </p>
            ) : null}
            {notice !== null ? <p className={styles.success}>{notice}</p> : null}
            {error !== null ? (
              <p role="alert" data-testid="model-profile-error">
                {commandErrorText(error, locale)}
              </p>
            ) : null}
        </div>
      </div>
      <p className={styles.scopeHint}>{t('settingsModelSmokeHint', locale)}</p>
    </section>
  );
}
