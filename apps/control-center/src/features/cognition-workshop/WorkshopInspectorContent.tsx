import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { WorkshopDetailResponse } from '@sapilume/core/control-center/workshop-contract';
import { workshopClient } from '../../api/workshop-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { useInspector } from '../../inspector/InspectorProvider';
import { pathForRoute } from '../../app/route-paths';

const STATE_LABELS = {
  received: 'workshopStateReceived',
  waiting_for_evidence: 'workshopStateWaiting',
  target_resolved: 'workshopStateTargetResolved',
  interpreting: 'workshopStateInterpreting',
  retry_pending: 'workshopStateRetry',
  applying: 'workshopStateApplying',
  completed: 'workshopStateCompleted',
  needs_target: 'workshopStateNeedsTarget',
  blocked_model_setup: 'workshopStateModelSetup',
  blocked_permission: 'workshopStatePermission',
  conflict: 'workshopStateConflict',
  failed: 'workshopStateFailed',
  discarded_deleted_generation: 'workshopStateDiscarded',
} as const;

export function WorkshopInspectorContent({ operationId }: { operationId: string }) {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const [detail, setDetail] = useState<WorkshopDetailResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [pageError, setPageError] = useState<unknown | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    setPageError(null);
    void workshopClient.cognitionOperationDetail(operationId, {}, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [operationId]);
  const loadMore = async () => {
    const current = detail;
    if (current === null || current.nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    setPageError(null);
    try {
      const next = await workshopClient.cognitionOperationDetail(
        operationId,
        { cursor: current.nextCursor },
      );
      const existing = new Set(current.artifacts.map(artifactKey));
      if (next.artifacts.some((artifact) => existing.has(artifactKey(artifact)))) {
        throw new Error('WORKSHOP_PAGE_OVERLAP');
      }
      setDetail((latest) => latest?.operationId === current.operationId
        ? { ...next, artifacts: [...current.artifacts, ...next.artifacts] }
        : latest);
    } catch (failure) {
      setPageError(failure);
    } finally {
      setLoadingMore(false);
    }
  };
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  const resultCognitionId = latestResultCognitionId(detail.artifacts);
  return (
    <div className={inspector.stack}>
      <section>
        <h3>{locale === 'zh' ? '触发与运行' : 'Trigger and operation'}</h3>
        <p>{detail.trigger.triggerKind} · {detail.trigger.sourceId ?? '—'}</p>
        <p>
          {t('detailOperationState', locale)}: {' '}
          {t(STATE_LABELS[detail.operation.state as keyof typeof STATE_LABELS] ?? 'workshopAllStates', locale)}
        </p>
        <p>{locale === 'zh' ? '尝试次数' : 'Attempt'}: {detail.operation.attempt}</p>
      </section>
      <section>
        <h3>{t('workshopBoundary', locale)}</h3>
        <p>{detail.operation.terminalReasonCode === 'TARGET_QUOTE_TOO_SHORT'
          ? (locale === 'zh' ? '请提供至少包含 3 个 Unicode 标量值的更长原文。' : 'Provide a longer exact quote with at least 3 Unicode scalar values.')
          : detail.operation.terminalReasonCode ?? '—'}</p>
        {detail.failure === null ? null : (
          <div role="alert">
            <p>{detail.failure.errorCode} · {detail.failure.retryable ? 'retryable' : 'terminal'} · attempt {detail.failure.attempt}</p>
            <p>{boundedValue(detail.failure.safeMessage)}</p>
            <p>{boundedValue(detail.failure.userAction)}</p>
          </div>
        )}
      </section>
      <section>
        <h3>{locale === 'zh' ? '过程产物' : 'Process artifacts'}</h3>
        {detail.artifacts.length === 0
          ? <p>{t('workshopNoInterpretation', locale)}</p>
          : detail.artifacts.map((artifact) => (
              <WorkshopArtifactRow key={artifactKey(artifact)} artifact={artifact} locale={locale} />
            ))}
        {detail.nextCursor === null ? null : (
          <button type="button" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore
              ? (locale === 'zh' ? '正在加载…' : 'Loading…')
              : (locale === 'zh' ? '加载更多' : 'Load more')}
          </button>
        )}
        {pageError === null ? null : <p role="alert">{commandErrorText(pageError, locale)}</p>}
      </section>
      {resultCognitionId === null ? null
        : <CognitionOrganizationSection
            cognitionId={resultCognitionId}
            locale={locale}
            agents={session?.agents ?? []}
          />}
    </div>
  );
}

type WorkshopArtifact = WorkshopDetailResponse['artifacts'][number];

function artifactKey(artifact: WorkshopArtifact): string {
  switch (artifact.kind) {
    case 'MODEL_CALL': return `${artifact.kind}:${artifact.modelCallId}`;
    case 'INTERPRETATION': return `${artifact.kind}:${artifact.interpretationId}`;
    case 'PROPOSAL': return `${artifact.kind}:${artifact.proposalId}`;
    case 'RELATION_CANDIDATE': return `${artifact.kind}:${artifact.candidateId}`;
    case 'ADMISSION': return `${artifact.kind}:${artifact.admissionId}`;
  }
}

function boundedValue(text: { value: string | null; truncated: boolean }): string {
  if (text.value === null) return '—';
  return text.truncated ? `${text.value}…` : text.value;
}

function latestResultCognitionId(artifacts: readonly WorkshopArtifact[]): string | null {
  for (let index = artifacts.length - 1; index >= 0; index -= 1) {
    const artifact = artifacts[index]!;
    if (artifact.kind === 'ADMISSION' && artifact.resultCognitionId !== null) {
      return artifact.resultCognitionId;
    }
  }
  return null;
}

function WorkshopArtifactRow({
  artifact,
  locale,
}: {
  artifact: WorkshopArtifact;
  locale: 'en' | 'zh';
}) {
  const { openInspector } = useInspector();
  switch (artifact.kind) {
    case 'MODEL_CALL':
      return (
        <p>
          {locale === 'zh' ? '模型调用' : 'Model call'} · {artifact.outcome} · {artifact.durationMs}ms · {' '}
          attempt {artifact.attempt} · {artifact.modelProfileFingerprint ?? '—'} · {' '}
          tokens {artifact.inputTokenCount ?? '—'}/{artifact.outputTokenCount ?? '—'} · {' '}
          cost {artifact.costMicrounits ?? '—'} μ
        </p>
      );
    case 'INTERPRETATION':
      return (
        <p>
          {locale === 'zh' ? '解释' : 'Interpretation'} · {artifact.proposedType} · {' '}
          {boundedValue(artifact.applicabilitySummary)} · {Math.round(artifact.confidence * 100)}% · {' '}
          {artifact.allowedInfluence.join(', ')} · {JSON.stringify(artifact.temporalValidity)} · {' '}
          {artifact.assertionStatus} · {boundedValue(artifact.rationaleSummary)}
        </p>
      );
    case 'PROPOSAL':
      return (
        <div>
          <p>
            {locale === 'zh' ? '提案' : 'Proposal'} · {artifact.type} · {boundedValue(artifact.statement)} · {' '}
            {boundedValue(artifact.applicabilitySummary)} · {artifact.allowedInfluence.join(', ')} · {' '}
            {JSON.stringify(artifact.temporalValidity)} · uncertainty {artifact.uncertainty} · {artifact.disposition}
          </p>
          <div className={inspector.linkList}>
            {artifact.evidenceSpans.map((span, index) => {
              const sourceId = span.sourceId;
              return sourceId === null
                ? <small key={span.evidenceSpanId}>{span.evidenceSpanId}</small>
                : (
                  <button
                    type="button"
                    key={span.evidenceSpanId}
                    onClick={(event) => openInspector(
                      {
                        kind: 'source',
                        id: sourceId,
                        evidenceSpanId: span.evidenceSpanId,
                      },
                      event.currentTarget,
                      pathForRoute('sources'),
                    )}
                  >
                    {t('workshopOpenEvidenceSpan', locale).replace('{index}', String(index + 1))}
                    <small>{span.evidenceSpanId}</small>
                  </button>
                );
            })}
          </div>
        </div>
      );
    case 'RELATION_CANDIDATE':
      return (
        <p>
          {locale === 'zh' ? '关系候选' : 'Relation candidate'} · {artifact.relationType} · {' '}
          {artifact.fromCognitionId ?? '—'}@{artifact.fromRevisionId ?? '—'} → {' '}
          {artifact.toCognitionId}@{artifact.toRevisionId} · {artifact.state} · {' '}
          {Math.round(artifact.confidence * 100)}% · {boundedValue(artifact.explanation)}
        </p>
      );
    case 'ADMISSION':
      return (
        <p>
          {locale === 'zh' ? '准入' : 'Admission'} · {artifact.decision} · {artifact.reasonCode} · {' '}
          {boundedValue(artifact.explanation)}
        </p>
      );
  }
}

function CognitionOrganizationSection({
  cognitionId,
  locale,
  agents,
}: {
  cognitionId: string;
  locale: 'en' | 'zh';
  agents: readonly { agentRegistrationId: string; displayName: string }[];
}) {
  const [organization, setOrganization] = useState<Awaited<
    ReturnType<typeof workshopClient.cognitionOrganization>
  > | null>(null);
  const [topicName, setTopicName] = useState('');
  const [collectionName, setCollectionName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const topicRequestId = useRef<string | null>(null);
  const collectionRequestId = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setOrganization(null);
    setError(null);
    void workshopClient.cognitionOrganization(cognitionId, {}, controller.signal).then(
      setOrganization,
      (failure) => !controller.signal.aborted && setError(failure),
    );
    return () => controller.abort();
  }, [cognitionId]);

  const command = async (operation: () => Promise<NonNullable<typeof organization>>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      setOrganization(await operation());
      return true;
    } catch (failure) {
      setError(failure);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const createTopic = (event: FormEvent) => {
    event.preventDefault();
    const displayName = topicName.trim();
    if (displayName === '') return;
    topicRequestId.current ??= crypto.randomUUID();
    void command(() => workshopClient.createTopic(cognitionId, displayName, topicRequestId.current!))
      .then((succeeded) => {
        if (!succeeded) return;
        topicRequestId.current = null;
        setTopicName('');
      });
  };
  const createCollection = (event: FormEvent) => {
    event.preventDefault();
    const displayName = collectionName.trim();
    if (displayName === '') return;
    collectionRequestId.current ??= crypto.randomUUID();
    void command(() => workshopClient.createCollection(
      cognitionId,
      displayName,
      collectionRequestId.current!,
    )).then((succeeded) => {
      if (!succeeded) return;
      collectionRequestId.current = null;
      setCollectionName('');
    });
  };
  const loadMore = async () => {
    if (organization === null || organization.nextCursor === null) return;
    setBusy(true);
    setError(null);
    try {
      const next = await workshopClient.cognitionOrganization(cognitionId, {
        cursor: organization.nextCursor,
      });
      setOrganization((current) => current === null ? next : {
        cognitionId: current.cognitionId,
        topics: [...current.topics, ...next.topics],
        collections: [...current.collections, ...next.collections],
        deliveryExceptions: [
          ...current.deliveryExceptions,
          ...next.deliveryExceptions,
        ],
        nextCursor: next.nextCursor,
      });
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3>{locale === 'zh' ? '整理与投递' : 'Organization and delivery'}</h3>
      {organization === null ? <p>{locale === 'zh' ? '正在读取整理信息…' : 'Loading organization…'}</p> : (
        <>
          <form className={inspector.dialogForm} onSubmit={createTopic}>
            <label htmlFor={`topic-${cognitionId}`}>{locale === 'zh' ? '主题' : 'Topic'}</label>
            <input
              id={`topic-${cognitionId}`}
              value={topicName}
              onChange={(event) => {
                topicRequestId.current = null;
                setTopicName(event.target.value);
              }}
              disabled={busy}
            />
            <div className={inspector.actionRow}>
              <button type="submit" disabled={busy || topicName.trim() === ''}>
                {locale === 'zh' ? '添加主题' : 'Add topic'}
              </button>
              {organization.topics.map((topic) => (
                <button
                  type="button"
                  key={topic.topicId}
                  disabled={busy}
                  onClick={() => void command(() => workshopClient.removeTopic(cognitionId, topic.topicId))}
                >
                  {topic.displayName} ×
                </button>
              ))}
            </div>
          </form>
          <form className={inspector.dialogForm} onSubmit={createCollection}>
            <label htmlFor={`collection-${cognitionId}`}>{locale === 'zh' ? '集合' : 'Collection'}</label>
            <input
              id={`collection-${cognitionId}`}
              value={collectionName}
              onChange={(event) => {
                collectionRequestId.current = null;
                setCollectionName(event.target.value);
              }}
              disabled={busy}
            />
            <div className={inspector.actionRow}>
              <button type="submit" disabled={busy || collectionName.trim() === ''}>
                {locale === 'zh' ? '添加集合' : 'Add collection'}
              </button>
              {organization.collections.map((collection) => (
                <button
                  type="button"
                  key={collection.collectionId}
                  disabled={busy}
                  onClick={() => void command(
                    () => workshopClient.removeCollection(cognitionId, collection.collectionId),
                  )}
                >
                  {collection.displayName} ×
                </button>
              ))}
            </div>
          </form>
          {agents.map((agent) => {
            const loadedDecision = organization.deliveryExceptions.find(
              (entry) => entry.agentRegistrationId === agent.agentRegistrationId,
            )?.decision;
            const decision = loadedDecision ?? (organization.nextCursor === null ? 'INHERIT' : 'NOT_LOADED');
            return (
              <label key={agent.agentRegistrationId}>
                {agent.displayName}
                <select
                  value={decision}
                  disabled={busy || decision === 'NOT_LOADED'}
                  onChange={(event) => void command(() => workshopClient.setDeliveryException(
                    cognitionId,
                    agent.agentRegistrationId,
                    event.target.value as 'INHERIT' | 'ALLOW' | 'DENY',
                  ))}
                >
                  {decision === 'NOT_LOADED' ? (
                    <option value="NOT_LOADED">
                      {locale === 'zh' ? '请先加载剩余整理项' : 'Load remaining organization items first'}
                    </option>
                  ) : null}
                  <option value="INHERIT">{locale === 'zh' ? '继承通道许可' : 'Inherit channel grant'}</option>
                  <option value="DENY">{locale === 'zh' ? '拒绝投递' : 'Deny delivery'}</option>
                  <option value="ALLOW" disabled={decision === 'INHERIT'}>
                    {locale === 'zh' ? '显式清除拒绝' : 'Explicitly clear denial'}
                  </option>
                </select>
              </label>
            );
          })}
          {organization.nextCursor === null ? null : (
            <button type="button" disabled={busy} onClick={() => void loadMore()}>
              {locale === 'zh' ? '加载更多整理项' : 'Load more organization items'}
            </button>
          )}
        </>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
