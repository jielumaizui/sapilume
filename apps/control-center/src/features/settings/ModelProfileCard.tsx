import type { EvidenceAnswerQualificationStatusResponse } from '@sapilume/core/control-center/context-contract';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { ModelProfileView, VectorIndexStatusResponse } from '@sapilume/core/control-center/user-control-contract';
import { type Locale, type ModelRole, RERANKER_CANDIDATE_LIMIT_MAX } from '@sapilume/core/user-control-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { userControlClient } from '../../api/user-control-client';
import type { StringKey } from '../../i18n';
import { translate as t } from '../../i18n';
import { evolutionText } from '../../i18n/evolution';
import { platformCopy } from '../../i18n/platform-copy';
import { adoptModelProfileResult, editModelProfileDraft, type ModelProfileDraft, modelProfileEditor, refreshModelProfileEditor } from './model-profile-editor';
import styles from './settings.module.css';
import { LlmFormatFields } from './LlmFormatFields';

const MODEL_ROLE_COPY = {
  LLM: {
    title: 'settingsModelTitle',
    description: 'settingsModelDescription',
    endpointHint: 'settingsModelEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/chat/completions',
  },
  EMBEDDING: {
    title: 'settingsEmbeddingTitle',
    description: 'settingsEmbeddingDescription',
    endpointHint: 'settingsEmbeddingEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/embeddings',
  },
  RERANKER: {
    title: 'settingsRerankerTitle',
    description: 'settingsRerankerDescription',
    endpointHint: 'settingsRerankerEndpointHint',
    endpointPlaceholder: 'https://models.example.com/v1/rerank',
  },
} satisfies Record<
  ModelRole,
  {
    title: StringKey;
    description: StringKey;
    endpointHint: StringKey;
    endpointPlaceholder: string;
  }
>;

type GrantPurpose =
  | 'COGNITION_INTERPRETATION'
  | 'COGNITION_CONSOLIDATION'
  | 'JUDGMENT_STANDARD_EXTRACTION'
  | 'JUDGMENT_REVIEW'
  | 'EXTERNAL_EVIDENCE_RELEVANCE'
  | 'EVIDENCE_ANSWER'
  | 'EMBEDDING_INDEX'
  | 'EMBEDDING_QUERY'
  | 'RERANK'
  | 'EVOLUTION_PROPOSAL'
  | 'EVOLUTION_EVALUATION';

const REMOTE_GRANTS = {
  LLM: [
    {
      purpose: 'COGNITION_INTERPRETATION',
      required: 'settingsInterpretationGrantRequired',
      action: 'settingsInterpretationGrantAction',
      testId: 'interpretation-grant-required',
    },
    {
      purpose: 'COGNITION_CONSOLIDATION',
      required: 'settingsConsolidationGrantRequired',
      action: 'settingsConsolidationGrantAction',
      testId: 'consolidation-grant-required',
    },
    {
      purpose: 'JUDGMENT_STANDARD_EXTRACTION',
      required: 'settingsJudgmentExtractionGrantRequired',
      action: 'settingsJudgmentExtractionGrantAction',
      testId: 'judgment-extraction-grant-required',
    },
    {
      purpose: 'JUDGMENT_REVIEW',
      required: 'settingsJudgmentReviewGrantRequired',
      action: 'settingsJudgmentReviewGrantAction',
      testId: 'judgment-review-grant-required',
    },
    {
      purpose: 'EXTERNAL_EVIDENCE_RELEVANCE',
      required: 'settingsExternalEvidenceRelevanceGrantRequired',
      action: 'settingsExternalEvidenceRelevanceGrantAction',
      testId: 'external-evidence-relevance-grant-required',
    },
    {
      purpose: 'EVIDENCE_ANSWER',
      required: 'settingsEvidenceAnswerGrantRequired',
      action: 'settingsEvidenceAnswerGrantAction',
      testId: 'evidence-answer-grant-required',
    },
  ],
  EMBEDDING: [
    {
      purpose: 'EMBEDDING_INDEX',
      required: 'settingsEmbeddingIndexGrantRequired',
      action: 'settingsEmbeddingIndexGrantAction',
      testId: 'embedding-index-grant-required',
    },
    {
      purpose: 'EMBEDDING_QUERY',
      required: 'settingsEmbeddingQueryGrantRequired',
      action: 'settingsEmbeddingQueryGrantAction',
      testId: 'embedding-query-grant-required',
    },
  ],
  RERANKER: [
    {
      purpose: 'RERANK',
      required: 'settingsRerankerGrantRequired',
      action: 'settingsRerankerGrantAction',
      testId: 'reranker-grant-required',
    },
  ],
} as const satisfies Record<
  ModelRole,
  readonly {
    purpose: GrantPurpose;
    required: StringKey;
    action: StringKey;
    testId: string;
  }[]
>;

const EVALUATION_GRANT = {
  purpose: 'EVOLUTION_EVALUATION',
  required: 'settingsModelEvaluationGrantRequired',
  action: 'settingsModelEvaluationGrantAction',
  testId: 'model-evolution-evaluation-grant-required',
} as const;

const PROPOSAL_GRANT = {
  purpose: 'EVOLUTION_PROPOSAL',
  required: 'modelProposalGrantRequired',
  action: 'modelProposalGrantAction',
  testId: 'model-evolution-proposal-grant-required',
} as const;

type AsyncOwner = 'profile' | 'qualification' | 'vector';

interface AsyncAdoptionGuard {
  readonly signal: AbortSignal | undefined;
  accepts(): boolean;
  sameLifetime(): boolean;
  cancel(): void;
}

type EditModelProfileDraft = <K extends keyof ModelProfileDraft>(key: K, value: ModelProfileDraft[K]) => void;

function ModelProfileFields({
  locale,
  platform,
  role,
  profile,
  draft,
  edit,
}: {
  readonly locale: Locale;
  readonly platform: ControlCenterSession['platform'];
  readonly role: ModelRole;
  readonly profile: ModelProfileView | null;
  readonly draft: ModelProfileDraft;
  readonly edit: EditModelProfileDraft;
}) {
  const copy = MODEL_ROLE_COPY[role];
  const endpointPlaceholder =
    role !== 'LLM'
      ? copy.endpointPlaceholder
      : {
          OPENAI_COMPATIBLE: 'https://models.example.com/v1/chat/completions',
          OPENAI_RESPONSES: 'https://models.example.com/v1/responses',
          ANTHROPIC_MESSAGES: 'https://models.example.com/v1/messages',
        }[draft.adapterKind];
  return (
    <>
      {role === 'LLM' ? <LlmFormatFields locale={locale} draft={draft} edit={edit} /> : null}
      <label>
        <span>{t('settingsModelEndpointLabel', locale)}</span>
        <small>{t(copy.endpointHint, locale)}</small>
        <input
          aria-label={t('settingsModelEndpointLabel', locale)}
          type="text"
          value={draft.endpointUrl}
          placeholder={endpointPlaceholder}
          onChange={(event) => edit('endpointUrl', event.target.value)}
        />
      </label>
      <label>
        <span>{t('settingsModelIdLabel', locale)}</span>
        <input aria-label={t('settingsModelIdLabel', locale)} type="text" value={draft.modelId} onChange={(event) => edit('modelId', event.target.value)} />
      </label>
      <label>
        <span>{t('settingsModelCredentialLabel', locale)}</span>
        <small>
          {profile !== null && profile.credentialSet
            ? t('settingsModelCredentialSet', locale).replace('{fingerprint}', profile.credentialFingerprint ?? '')
            : t('settingsModelCredentialUnset', locale)}
        </small>
        <select
          aria-label={t('settingsModelCredentialActionLabel', locale)}
          value={draft.credentialAction}
          onChange={(event) => edit('credentialAction', event.target.value as 'keep' | 'set' | 'clear')}
        >
          <option value="keep">{t('settingsModelCredentialKeep', locale)}</option>
          <option value="set">{t('settingsModelCredentialSetAction', locale)}</option>
          <option value="clear">{t('settingsModelCredentialClear', locale)}</option>
        </select>
      </label>
      {draft.credentialAction === 'set' ? (
        <label>
          <span>{platformCopy('settingsModelCredentialSecretLabel', locale, platform)}</span>
          <input
            aria-label={platformCopy('settingsModelCredentialSecretLabel', locale, platform)}
            type="password"
            autoComplete="off"
            value={draft.secret}
            onChange={(event) => edit('secret', event.target.value)}
          />
        </label>
      ) : null}
      {role === 'LLM' ? (
        <>
          <label>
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
        </>
      ) : role === 'EMBEDDING' ? (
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
    </>
  );
}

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
  platform,
  role,
  initialProfile,
  cardKey,
  removable = false,
  onChanged,
}: {
  locale: Locale;
  platform: ControlCenterSession['platform'];
  role: ModelRole;
  initialProfile: ModelProfileView | null;
  cardKey?: string;
  removable?: boolean;
  onChanged?: () => void;
}) {
  const [editor, setEditor] = useState(() => modelProfileEditor(initialProfile, role));
  const [vectorStatus, setVectorStatus] = useState<VectorIndexStatusResponse | null>(null);
  const [answerQualification, setAnswerQualification] = useState<EvidenceAnswerQualificationStatusResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { profile, draft } = editor;
  const profileId = profile?.profileId ?? null;
  const profileGeneration = profile?.generation ?? null;
  const lifetime = useRef(0);
  const renderedProfile = useRef({ role, profileId, generation: profileGeneration });
  renderedProfile.current = { role, profileId, generation: profileGeneration };
  const renderedInput = useRef({ role, profileId: initialProfile?.profileId ?? null, generation: initialProfile?.generation ?? null });
  const requestOwners = useRef<Record<AsyncOwner, { sequence: number; controller: AbortController | null }>>({
    profile: { sequence: 0, controller: null },
    qualification: { sequence: 0, controller: null },
    vector: { sequence: 0, controller: null },
  });
  const nextInput = { role, profileId: initialProfile?.profileId ?? null, generation: initialProfile?.generation ?? null };
  const inputChanged =
    renderedInput.current.role !== nextInput.role ||
    renderedInput.current.profileId !== nextInput.profileId ||
    renderedInput.current.generation !== nextInput.generation;
  const inputMatchesEditor =
    editor.role === role && editor.profile?.profileId === (initialProfile?.profileId ?? undefined) && editor.profile?.generation === initialProfile?.generation;
  const inputSupersedesEditor = inputChanged && !inputMatchesEditor;
  if (inputChanged) {
    renderedInput.current = nextInput;
    if (inputSupersedesEditor) lifetime.current += 1;
  }

  const invalidateRequest = useCallback((owner: AsyncOwner) => {
    const current = requestOwners.current[owner];
    current.controller?.abort();
    current.controller = null;
    current.sequence += 1;
  }, []);

  const beginRequest = useCallback(
    (owner: AsyncOwner, cancellable: boolean = false): AsyncAdoptionGuard => {
      if (owner === 'profile') {
        invalidateRequest('qualification');
        invalidateRequest('vector');
      }
      const current = requestOwners.current[owner];
      current.controller?.abort();
      const controller = cancellable ? new AbortController() : null;
      const sequence = current.sequence + 1;
      const requestLifetime = lifetime.current;
      current.controller = controller;
      current.sequence = sequence;
      let active = true;
      return {
        signal: controller?.signal,
        accepts: () => active && lifetime.current === requestLifetime && requestOwners.current[owner].sequence === sequence,
        sameLifetime: () => lifetime.current === requestLifetime,
        cancel: () => {
          active = false;
          const latest = requestOwners.current[owner];
          if (latest.sequence === sequence) {
            controller?.abort();
            latest.controller = null;
          }
        },
      };
    },
    [invalidateRequest],
  );

  useEffect(() => {
    if (inputSupersedesEditor) {
      invalidateRequest('profile');
      invalidateRequest('qualification');
      invalidateRequest('vector');
      setBusy(null);
      setError(null);
      setNotice(null);
      setVectorStatus(null);
      setAnswerQualification(null);
    }
    setEditor((current) => refreshModelProfileEditor(current, initialProfile, role));
  }, [initialProfile, inputSupersedesEditor, invalidateRequest, role]);

  useEffect(
    () => () => {
      lifetime.current += 1;
      invalidateRequest('profile');
      invalidateRequest('qualification');
      invalidateRequest('vector');
    },
    [invalidateRequest],
  );

  useEffect(() => {
    if (role !== 'EMBEDDING') {
      invalidateRequest('vector');
      setVectorStatus(null);
      return;
    }
    const request = beginRequest('vector', true);
    const requestProfile = { role, profileId, generation: profileGeneration };
    void userControlClient
      .vectorIndexStatus(request.signal)
      .then((status) => {
        const current = renderedProfile.current;
        if (
          request.accepts() &&
          current.role === requestProfile.role &&
          current.profileId === requestProfile.profileId &&
          current.generation === requestProfile.generation
        ) {
          setVectorStatus(status);
        }
      })
      .catch((failure) => {
        const current = renderedProfile.current;
        if (
          request.accepts() &&
          current.role === requestProfile.role &&
          current.profileId === requestProfile.profileId &&
          current.generation === requestProfile.generation
        ) {
          setError(() => failure);
        }
      });
    return request.cancel;
  }, [beginRequest, invalidateRequest, profileGeneration, profileId, role]);

  useEffect(() => {
    if (role !== 'EMBEDDING' || vectorStatus?.readiness !== 'BUILDING' || busy !== null) return;
    let request: AsyncAdoptionGuard | null = null;
    const timer = window.setTimeout(() => {
      request = beginRequest('vector', true);
      void userControlClient
        .vectorIndexStatus(request.signal)
        .then((status) => {
          if (request?.accepts()) setVectorStatus(status);
        })
        .catch((failure) => {
          if (request?.accepts()) setError(() => failure);
        });
    }, 1_000);
    return () => {
      window.clearTimeout(timer);
      request?.cancel();
    };
  }, [beginRequest, busy, role, vectorStatus]);

  useEffect(() => {
    if (role !== 'LLM' || profile?.state !== 'active') {
      setAnswerQualification(null);
      return;
    }
    const request = beginRequest('qualification', true);
    const requestProfile = { role, profileId, generation: profileGeneration };
    setAnswerQualification(null);
    void userControlClient
      .evidenceAnswerQualificationStatus(request.signal)
      .then((status) => {
        const current = renderedProfile.current;
        if (
          request.accepts() &&
          current.role === requestProfile.role &&
          current.profileId === requestProfile.profileId &&
          current.generation === requestProfile.generation
        ) {
          setAnswerQualification(status);
        }
      })
      .catch((failure) => {
        const current = renderedProfile.current;
        if (
          request.accepts() &&
          current.role === requestProfile.role &&
          current.profileId === requestProfile.profileId &&
          current.generation === requestProfile.generation
        ) {
          setError(() => failure);
        }
      });
    return request.cancel;
  }, [beginRequest, profile?.state, profileGeneration, profileId, role]);

  const edit = <K extends keyof ModelProfileDraft>(key: K, value: ModelProfileDraft[K]) => {
    setEditor((current) => editModelProfileDraft(current, key, value));
  };

  const run = async (action: string, owner: AsyncOwner, operation: (request: AsyncAdoptionGuard) => Promise<void>) => {
    const request = beginRequest(owner);
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      await operation(request);
    } catch (failure) {
      if (request.accepts()) setError(() => failure);
    } finally {
      if (request.sameLifetime()) setBusy((current) => (current === action ? null : current));
    }
  };

  const save = () => {
    const submitted = editor;
    return run('save', 'profile', async (request) => {
      const credential: { action: 'keep' } | { action: 'set'; secret: string } | { action: 'clear' } =
        submitted.draft.credentialAction === 'set'
          ? { action: 'set', secret: submitted.draft.secret }
          : submitted.draft.credentialAction === 'clear'
            ? { action: 'clear' }
            : { action: 'keep' };
      const common = {
        profileId: submitted.profile?.profileId,
        expectedGeneration: submitted.profile?.generation,
        endpointUrl: submitted.draft.endpointUrl,
        modelId: submitted.draft.modelId,
        credential,
        timeoutMs: Number(submitted.draft.timeoutMs),
      };
      const next =
        role === 'LLM'
          ? await userControlClient.saveModelProfile({
              role,
              ...common,
              adapterKind: submitted.draft.adapterKind,
              structuredOutput: submitted.draft.structuredOutput,
              inputBudgetTokens: Number(submitted.draft.inputBudgetTokens),
              outputBudgetTokens: Number(submitted.draft.outputBudgetTokens),
            })
          : role === 'EMBEDDING'
            ? await userControlClient.saveModelProfile({
                role,
                ...common,
                dimension: Number(submitted.draft.dimension),
              })
            : await userControlClient.saveModelProfile({
                role,
                ...common,
                candidateLimit: Number(submitted.draft.candidateLimit),
              });
      if (!request.accepts()) return;
      setEditor((current) => (request.accepts() ? adoptModelProfileResult(current, submitted, next, role) : current));
      if (request.accepts()) setNotice(t('settingsModelSaved', locale));
      if (request.accepts()) onChanged?.();
    });
  };

  const smoke = () => {
    const submitted = editor;
    return run('smoke', 'profile', async (request) => {
      if (submitted.profile === null) return;
      const next = await userControlClient.smokeModelProfile(role, {
        profileId: submitted.profile.profileId,
        expectedGeneration: submitted.profile.generation,
      });
      if (!request.accepts()) return;
      setEditor((current) => (request.accepts() ? adoptModelProfileResult(current, submitted, next, role) : current));
      if (request.accepts()) setNotice(t('settingsModelSmokePassed', locale));
      if (request.accepts()) onChanged?.();
    });
  };

  const activate = () => {
    const submitted = editor;
    return run('activate', 'profile', async (request) => {
      if (submitted.profile === null) return;
      const next = await userControlClient.activateModelProfile(role, {
        profileId: submitted.profile.profileId,
        expectedGeneration: submitted.profile.generation,
      });
      if (!request.accepts()) return;
      setEditor((current) => (request.accepts() ? adoptModelProfileResult(current, submitted, next, role) : current));
      if (request.accepts()) setNotice(t('settingsModelActivated', locale));
      if (request.accepts()) onChanged?.();
    });
  };

  const grantProcessing = (purpose: GrantPurpose) => {
    const submitted = editor;
    return run(`grant-${purpose}`, 'profile', async (request) => {
      if (submitted.profile === null) return;
      const common = {
        processingLocation: 'REMOTE',
        providerId: submitted.profile.profileId,
        profileGeneration: submitted.profile.generation,
        destinationFingerprint: submitted.profile.destinationFingerprint,
      } as const;
      if (
        purpose !== 'EVOLUTION_EVALUATION' &&
        !(role === 'LLM' && purpose === 'EVOLUTION_PROPOSAL') &&
        !REMOTE_GRANTS[role].some((grant) => grant.purpose === purpose)
      ) {
        throw new Error('model purpose does not belong to this role');
      }
      await dataLifecycleClient.grantDataUse('MODEL_PROCESSING', {
        ...common,
        modelRole: role,
        modelPurpose: purpose,
      });
      if (!request.accepts()) return;
      const refreshed = await userControlClient.modelProfileById(role, submitted.profile.profileId);
      if (!request.accepts()) return;
      setEditor((current) => (request.accepts() ? adoptModelProfileResult(current, submitted, refreshed, role) : current));
      if (request.accepts()) onChanged?.();
      if (role === 'EMBEDDING') {
        const vectorRequest = beginRequest('vector', true);
        try {
          const status = await userControlClient.vectorIndexStatus(vectorRequest.signal);
          if (vectorRequest.accepts()) setVectorStatus(status);
        } catch (failure) {
          if (vectorRequest.accepts()) throw failure;
        }
      }
      if (request.accepts()) setNotice(t('settingsModelGrantSaved', locale));
    });
  };

  const qualifyEvidenceAnswer = (modelIdentityKind: 'IMMUTABLE_REVISION' | 'MUTABLE_ALIAS') =>
    run(`qualify-${modelIdentityKind}`, 'qualification', async (request) => {
      const status = await userControlClient.qualifyEvidenceAnswer(modelIdentityKind);
      if (!request.accepts()) return;
      setAnswerQualification(status);
      setNotice(t('settingsEvidenceAnswerQualificationSaved', locale));
    });

  const rebuildVectors = () =>
    run('rebuild', 'vector', async (request) => {
      const status = await userControlClient.rebuildVectorIndex();
      if (!request.accepts()) return;
      setVectorStatus(status);
      setNotice(status.readiness === 'CURRENT' ? t('settingsEmbeddingRebuildCompleted', locale) : t('settingsEmbeddingRebuildStarted', locale));
    });

  const remove = () => {
    const submitted = editor.profile;
    return run('remove', 'profile', async (request) => {
      if (submitted === null) return;
      await userControlClient.removeModelProfile(role, submitted.profileId, submitted.generation);
      if (request.accepts()) onChanged?.();
    });
  };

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
  const grantedPurposes = new Set(profile?.remoteProcessingGrants ?? []);
  const requiredGrants = REMOTE_GRANTS[role];
  const embeddingIndexGranted = grantedPurposes.has('EMBEDDING_INDEX');
  const allPurposesGranted = requiredGrants.every(({ purpose }) => grantedPurposes.has(purpose));
  const copy = MODEL_ROLE_COPY[role];

  return (
    <section
      className={`${styles.languageCard} ${styles.modelRoleCard}`}
      aria-labelledby={`model-profile-heading-${role.toLowerCase()}${cardKey === undefined ? '' : `-${cardKey}`}`}
      data-testid={`model-profile-${role.toLowerCase()}${cardKey === undefined ? '' : `-${cardKey}`}`}
    >
      <div className={styles.modelRoleBar} aria-hidden="true" />
      <div>
        <p>{t('settingsModelEyebrow', locale)}</p>
        <h2 id={`model-profile-heading-${role.toLowerCase()}${cardKey === undefined ? '' : `-${cardKey}`}`}>
          <span className={styles.modelRoleName}>{role}</span> <span className={styles.modelRoleTitle}>{t(copy.title, locale)}</span>
        </h2>
        <p>{t(copy.description, locale)}</p>
      </div>
      <div className={styles.preferenceGrid}>
        <ModelProfileFields locale={locale} platform={platform} role={role} profile={profile} draft={draft} edit={edit} />
        <div>
          <button type="button" disabled={busy !== null || draft.endpointUrl.trim() === '' || draft.modelId.trim() === ''} onClick={() => void save()}>
            {t('settingsModelSave', locale)}
          </button>{' '}
          <button
            type="button"
            disabled={busy !== null || profile === null || (profile.state !== 'candidate' && profile.state !== 'verified')}
            onClick={() => void smoke()}
          >
            {t('settingsModelSmoke', locale)}
          </button>{' '}
          <button type="button" disabled={busy !== null || profile === null || profile.state !== 'verified'} onClick={() => void activate()}>
            {t('settingsModelActivate', locale)}
          </button>
          {removable && profile !== null && profile.state !== 'active' ? (
            <button type="button" disabled={busy !== null} onClick={() => void remove()}>
              {locale === 'zh' ? '移除备用' : 'Remove backup'}
            </button>
          ) : null}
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
          {profile !== null && (profile.state === 'verified' || profile.state === 'active')
            ? [...(role === 'LLM' ? [PROPOSAL_GRANT] : []), EVALUATION_GRANT, ...requiredGrants]
                .filter(({ purpose }) => !grantedPurposes.has(purpose))
                .map(({ purpose, required, action, testId }) => (
                  <p className={styles.scopeHint} data-testid={testId} key={purpose}>
                    {purpose === 'EVOLUTION_PROPOSAL' ? evolutionText(required, locale) : t(required, locale)}{' '}
                    <button type="button" disabled={busy !== null} onClick={() => void grantProcessing(purpose)}>
                      {purpose === 'EVOLUTION_PROPOSAL' ? evolutionText(action, locale) : t(action, locale)}
                    </button>
                  </p>
                ))
            : null}
          {profile !== null && profile.state === 'active' && role === 'LLM' && answerQualification !== null ? (
            <section className={styles.scopeHint} data-testid="evidence-answer-qualification">
              <strong>{t('settingsEvidenceAnswerQualificationTitle', locale)}</strong>{' '}
              {answerQualification.state === 'QUALIFIED'
                ? t('settingsEvidenceAnswerQualificationPassed', locale)
                    .replace('{qualified}', String(answerQualification.qualifiedModes))
                    .replace('{total}', String(answerQualification.executableModes))
                : t(
                    answerQualification.state === 'EXPIRED' ? 'settingsEvidenceAnswerQualificationExpired' : 'settingsEvidenceAnswerQualificationUnqualified',
                    locale,
                  )}{' '}
              {answerQualification.expiresAtMs === null
                ? null
                : `${t('settingsEvidenceAnswerQualificationExpires', locale).replace('{time}', new Date(answerQualification.expiresAtMs).toLocaleString())} `}
              <button type="button" disabled={busy !== null} onClick={() => void qualifyEvidenceAnswer('IMMUTABLE_REVISION')}>
                {t('settingsEvidenceAnswerQualificationImmutable', locale)}
              </button>{' '}
              <button type="button" disabled={busy !== null} onClick={() => void qualifyEvidenceAnswer('MUTABLE_ALIAS')}>
                {t('settingsEvidenceAnswerQualificationMutable', locale)}
              </button>
            </section>
          ) : null}
          {role === 'EMBEDDING' && profile !== null && profile.state === 'active' && embeddingIndexGranted ? (
            <p className={styles.scopeHint} data-testid="vector-index-status">
              {t('settingsEmbeddingVectorLabel', locale)}
              {vectorStatus?.readiness ?? 'UNAVAILABLE'}
              {vectorStatus?.failed === null || vectorStatus?.failed === undefined
                ? ' '
                : ` · ${t('settingsEmbeddingVectorFailure', locale).replace('{code}', vectorStatus.failed.lastErrorCode ?? 'UNKNOWN')} `}
              <button type="button" disabled={busy !== null} onClick={() => void rebuildVectors()}>
                {t('settingsEmbeddingRebuild', locale)}
              </button>
            </p>
          ) : null}
          {profile !== null && profile.state === 'active' && allPurposesGranted ? (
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
