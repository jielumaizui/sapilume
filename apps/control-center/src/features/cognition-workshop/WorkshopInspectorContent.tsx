import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { WorkshopDetailResponse } from '@sapilume/core/control-center/workshop-contract';
import { hasAgentProvider } from '@sapilume/core/agent-connection-contract';
import { workshopClient } from '../../api/workshop-client';
import { hiveClient } from '../../api/hive-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { useInspector } from '../../inspector/InspectorProvider';
import { pathForRoute } from '../../app/route-paths';
import { JudgmentStandardDetails } from '../cognition/JudgmentStandardDetails';
import { JudgmentStandardProposalAssessment } from './JudgmentStandardProposalAssessment';
import { WORKSHOP_STATE_LABELS } from './workshop-state-labels';

const OPERATION_REASON_LABELS = {
  DISCARDED_DELETED_GENERATION: { zh: '相关内容已删除，本次操作已丢弃', en: 'Related content was deleted; this operation was discarded' },
  TARGET_HINT_MISSING: { zh: '缺少要处理的目标线索', en: 'No target hint was provided' },
  TARGET_EVIDENCE_REF_NOT_FOUND: { zh: '找不到指定的证据引用', en: 'The selected evidence reference was not found' },
  TARGET_EVIDENCE_INELIGIBLE: { zh: '指定证据不符合处理条件', en: 'The selected evidence is not eligible' },
  TARGET_QUOTE_TOO_SHORT: { zh: '请提供至少包含 3 个 Unicode 标量值的更长原文', en: 'Provide a longer exact quote with at least 3 Unicode scalar values' },
  TARGET_QUOTE_INDEX_UPDATING: { zh: '原文索引仍在更新', en: 'The exact quote index is still updating' },
  TARGET_QUOTE_NOT_FOUND: { zh: '未找到指定原文', en: 'The exact quote was not found' },
  TARGET_QUOTE_AMBIGUOUS: { zh: '指定原文对应多个位置，请缩小范围', en: 'The exact quote matches multiple locations; narrow the target' },
  COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED: { zh: '解释轮次已达上限', en: 'Interpretation round limit was reached' },
  COGNITION_NO_ADMISSIBLE_INTERPRETATION: { zh: '没有符合准入条件的解释', en: 'No interpretation met admission requirements' },
  COGNITION_EVIDENCE_VANISHED: { zh: '所依据的证据已不可用', en: 'The supporting evidence is no longer available' },
  NO_CHANGE_IDEMPOTENT: { zh: '内容没有变化', en: 'No change was needed' },
  PROCEDURE_HYPOTHESIS_DEFERRED_TO_WORKSHOP: { zh: '流程假设已留在 Workshop 待审', en: 'Procedure hypothesis remains in Workshop for review' },
  JUDGMENT_STANDARD_PROPOSAL_DEFERRED: { zh: '判断标准提案已留在 Workshop 待审', en: 'Judgment standard proposal remains in Workshop for review' },
  DISTILLATION_SUBJECT_MISSING: { zh: '缺少可提炼的对象', en: 'No subject is available for distillation' },
  TURN_ACCEPTANCE_ORDER_UNKNOWN: { zh: '无法确认原生轮次的接收顺序', en: 'Native turn acceptance order could not be verified' },
  COGNITION_LEXICAL_INDEX_STALE: { zh: '认知词汇索引需要更新', en: 'Cognition lexical index needs updating' },
  COGNITION_HEAD_UNRESOLVED: { zh: '无法确定当前认知版本', en: 'Current cognition revision could not be resolved' },
  COGNITION_TARGET_UNAVAILABLE: { zh: '目标认知不可用', en: 'Target cognition is unavailable' },
  COGNITION_HEAD_MOVED: { zh: '目标认知已有新版本', en: 'Target cognition has a newer revision' },
  COGNITION_TARGET_BUSY: { zh: '目标认知正在处理其他操作', en: 'Target cognition is busy' },
  COGNITION_ALREADY_WITHDRAWN: { zh: '目标认知已撤回', en: 'Target cognition was already withdrawn' },
  COGNITION_TARGET_WITHDRAWN: { zh: '目标认知已撤回', en: 'Target cognition was withdrawn' },
  CORRECTION_MATCHES_CURRENT_HEAD: { zh: '纠正内容与当前版本相同', en: 'Correction matches the current revision' },
  COGNITION_CORRECTED: { zh: '认知已纠正', en: 'Cognition was corrected' },
  COGNITION_WITHDRAWN: { zh: '认知已撤回', en: 'Cognition was withdrawn' },
  REINFORCED_EXISTING_COGNITION: { zh: '已有认知得到补充证据', en: 'Existing cognition was reinforced' },
  MODEL_REQUEST_TIMEOUT: { zh: '模型请求超时', en: 'Model request timed out' },
  MODEL_NETWORK_TRANSIENT: { zh: '模型网络暂时不可用', en: 'Model network is temporarily unavailable' },
  MODEL_HTTP_TRANSIENT: { zh: '模型服务暂时不可用', en: 'Model service is temporarily unavailable' },
  MODEL_ENDPOINT_INVALID: { zh: '模型服务地址无效', en: 'Model service endpoint is invalid' },
  MODEL_ENDPOINT_REDIRECT: { zh: '模型服务发生不允许的跳转', en: 'Model service redirected unexpectedly' },
  MODEL_HTTP_PERMANENT: { zh: '模型服务拒绝了请求', en: 'Model service rejected the request' },
  MODEL_INPUT_TOO_LARGE: { zh: '模型输入超过上限', en: 'Model input exceeded the limit' },
  MODEL_RESPONSE_TOO_LARGE: { zh: '模型响应超过上限', en: 'Model response exceeded the limit' },
  MODEL_OUTPUT_INVALID: { zh: '模型输出无法验证', en: 'Model output could not be validated' },
  MODEL_CALL_ABORTED: { zh: '模型调用已中止', en: 'Model call was aborted' },
  MODEL_PROFILE_SNAPSHOT_STALE: { zh: '模型配置已变更', en: 'Model profile changed during the operation' },
  MODEL_PERMISSION_SNAPSHOT_STALE: { zh: '模型用途授权已变更', en: 'Model-use authorization changed during the operation' },
  CONSOLIDATION_HEAD_CUT_STALE: { zh: '归并时认知版本已变化', en: 'Cognition revision changed during consolidation' },
  CONSOLIDATION_EVIDENCE_CUT_STALE: { zh: '归并时证据已变化', en: 'Evidence changed during consolidation' },
  CONSOLIDATION_DENY_CUT_UNBOUNDED: { zh: '归并的拒绝条件无法界定', en: 'Consolidation denial boundary could not be bounded' },
  CONSOLIDATION_NO_ADMISSIBLE_JUDGMENT: { zh: '归并未形成可准入的判断', en: 'Consolidation produced no admissible judgment' },
  COGNITION_OPERATION_LEASE_EXPIRED: { zh: '操作执行期限已过', en: 'Operation execution lease expired' },
  DISCARDED_BY_RESTORE: { zh: '数据恢复后本次操作已丢弃', en: 'Operation was discarded after data restore' },
  OPERATION_FAILED_UNCLASSIFIED: { zh: '操作失败；可查看诊断记录', en: 'Operation failed; check diagnostics for details' },
} satisfies Record<NonNullable<WorkshopDetailResponse['operation']['terminalReasonCode']>, Record<'zh' | 'en', string>>;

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
      const next = await workshopClient.cognitionOperationDetail(operationId, { cursor: current.nextCursor });
      const existing = new Set(current.artifacts.map(artifactKey));
      if (next.artifacts.some((artifact) => existing.has(artifactKey(artifact)))) {
        throw new Error('WORKSHOP_PAGE_OVERLAP');
      }
      setDetail((latest) => (latest?.operationId === current.operationId ? { ...next, artifacts: [...current.artifacts, ...next.artifacts] } : latest));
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
        <p>
          {detail.trigger.triggerKind} · {detail.trigger.sourceId ?? '—'}
        </p>
        <p>
          {t('detailOperationState', locale)}:{' '}
          {t(WORKSHOP_STATE_LABELS[detail.operation.state as keyof typeof WORKSHOP_STATE_LABELS] ?? 'workshopAllStates', locale)}
        </p>
        <p>
          {locale === 'zh' ? '尝试次数' : 'Attempt'}: {detail.operation.attempt}
        </p>
        <p>
          {locale === 'zh' ? '实际解释轮次' : 'Actual interpretation rounds'}: {detail.operation.interpretationRounds}/
          {detail.operation.effectiveMaxRounds ?? '—'} · {locale === 'zh' ? '未知 HTTP 尝试' : 'Unknown HTTP attempts'}: {detail.operation.unknownAttemptCount}
        </p>
        {detail.operation.guidanceAssetId === null ? null : (
          <p>
            {locale === 'zh' ? '经批准的指导槽' : 'Approved guidance slot'}: {detail.operation.guidanceAssetId}
          </p>
        )}
      </section>
      {detail.judgmentStandard === null ? null : <JudgmentStandardDetails standard={detail.judgmentStandard} locale={locale} />}
      <section>
        <h3>{t('workshopBoundary', locale)}</h3>
        <p>{detail.operation.terminalReasonCode === null ? '—' : OPERATION_REASON_LABELS[detail.operation.terminalReasonCode][locale]}</p>
        {detail.failure === null ? null : (
          <div role="alert">
            <p>
              {OPERATION_REASON_LABELS[detail.failure.errorCode][locale]} ·{' '}
              {detail.failure.retryable ? (locale === 'zh' ? '待重试' : 'Retry pending') : locale === 'zh' ? '已终止' : 'Terminal'} ·{' '}
              {locale === 'zh' ? '第' : 'Attempt '}
              {detail.failure.attempt}
              {locale === 'zh' ? '次尝试' : ''}
            </p>
          </div>
        )}
      </section>
      <section>
        <h3>{locale === 'zh' ? '过程产物' : 'Process artifacts'}</h3>
        {detail.artifacts.length === 0 ? (
          <p>{t('workshopNoInterpretation', locale)}</p>
        ) : (
          detail.artifacts.map((artifact) => <WorkshopArtifactRow key={artifactKey(artifact)} artifact={artifact} locale={locale} />)
        )}
        {detail.nextCursor === null ? null : (
          <button type="button" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? (locale === 'zh' ? '正在加载…' : 'Loading…') : locale === 'zh' ? '加载更多' : 'Load more'}
          </button>
        )}
        {pageError === null ? null : <p role="alert">{commandErrorText(pageError, locale)}</p>}
      </section>
      {resultCognitionId === null ? null : (
        <CognitionOrganizationSection
          cognitionId={resultCognitionId}
          locale={locale}
          agents={(session?.agents ?? []).filter(hasAgentProvider).map((agent) => ({
            agentRegistrationId: agent.provider.agentRegistrationId,
            displayName: agent.displayName,
          }))}
        />
      )}
    </div>
  );
}

type WorkshopArtifact = WorkshopDetailResponse['artifacts'][number];

function artifactKey(artifact: WorkshopArtifact): string {
  switch (artifact.kind) {
    case 'EPISODE':
      return `${artifact.kind}:${artifact.episodeId}`;
    case 'COVERAGE_WINDOW':
      return `${artifact.kind}:${artifact.segmentId}`;
    case 'CONSOLIDATION_CUT':
      return `${artifact.kind}:${artifact.cutId}`;
    case 'MODEL_CALL':
      return `${artifact.kind}:${artifact.modelCallId}`;
    case 'INTERPRETATION':
      return `${artifact.kind}:${artifact.interpretationId}`;
    case 'PROPOSAL':
      return `${artifact.kind}:${artifact.proposalId}`;
    case 'RELATION_CANDIDATE':
      return `${artifact.kind}:${artifact.candidateId}`;
    case 'ADMISSION':
      return `${artifact.kind}:${artifact.admissionId}`;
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

function WorkshopArtifactRow({ artifact, locale }: { artifact: WorkshopArtifact; locale: 'en' | 'zh' }) {
  if (artifact.kind === 'EPISODE' || artifact.kind === 'COVERAGE_WINDOW' || artifact.kind === 'CONSOLIDATION_CUT') {
    return <WorkshopTimelineArtifactRow artifact={artifact} locale={locale} />;
  }
  return <InspectableWorkshopArtifactRow artifact={artifact} locale={locale} />;
}

type WorkshopTimelineArtifact = Extract<WorkshopArtifact, { readonly kind: 'EPISODE' | 'COVERAGE_WINDOW' | 'CONSOLIDATION_CUT' }>;

const TIMELINE_LABELS_ZH: Readonly<Record<string, string>> = {
  OPEN: '开放',
  CLOSED: '已闭合',
  COVERED: '已覆盖',
  WAITING_FOR_CONTEXT: '等待上下文',
  FAILED: '失败',
  HOLE: '缺口',
  OPEN_TAIL: '开放尾部',
  CLOSE: '闭合',
  KEEP_OPEN: '保持开放',
  WAIT_FOR_CONTEXT: '等待上下文',
  PROPOSED: '提案已处理',
  EVIDENCE_ONLY: '仅保留证据',
  NO_DURABLE_VALUE: '无持久价值',
  DEFERRED: '延后处理',
  COVERED_NO_CANDIDATE: '未形成候选',
  EXPLICIT_HANDLED: '显式处理完成',
  HISTORICAL_UNAVAILABLE: '历史结果不可用',
  WINDOW_STARTED: '窗口开始',
  INCOMPLETE_TURN: '原生轮次尚未完成',
  OPEN_CLAIMS: '仍有未决主张',
  CHUNK_EXCEEDS_BUDGET: '单元超过处理预算',
  TURN_EVENT_ORDER_INVALID: '原生事件顺序无效',
  MODEL_FAILED: '模型处理失败',
  F1_OPEN_TAIL: '历史开放尾部',
};

function timelineLabel(code: string | null, locale: 'en' | 'zh'): string {
  if (code === null) return '—';
  return locale === 'zh' ? (TIMELINE_LABELS_ZH[code] ?? code) : code.toLowerCase().replaceAll('_', ' ');
}

export function WorkshopTimelineArtifactRow({ artifact, locale }: { artifact: WorkshopTimelineArtifact; locale: 'en' | 'zh' }) {
  if (artifact.kind === 'EPISODE') {
    return (
      <p data-workshop-artifact="episode">
        {locale === 'zh' ? '认知片段' : 'Episode'} #{artifact.episodeSeq} · {timelineLabel(artifact.status, locale)} · {artifact.startSeq}–{artifact.endSeq} ·{' '}
        {timelineLabel(artifact.boundaryReasonCode, locale)} · {locale === 'zh' ? '未决主张' : 'open claims'} {artifact.openClaimSpanIds.length}
      </p>
    );
  }
  if (artifact.kind === 'CONSOLIDATION_CUT') {
    return (
      <p data-workshop-artifact="consolidation-cut">
        {locale === 'zh' ? '整合切片' : 'Consolidation cut'} #{artifact.cutSeq} · {locale === 'zh' ? '输入认知' : 'input revisions'}{' '}
        {artifact.inputRevisionIds.length} · {locale === 'zh' ? '证据片段' : 'evidence spans'} {artifact.evidenceSpanIds.length} ·{' '}
        {artifact.allowedInfluence.join(', ')} · DENY {artifact.deniedAgentIds.length}
      </p>
    );
  }
  const partialOrdinal = artifact.partialThroughOrdinal === 0 ? '' : `:${artifact.partialThroughOrdinal}`;
  const result = timelineLabel(artifact.resultKind ?? artifact.gapCode, locale);
  return (
    <p data-workshop-artifact="coverage-window">
      {locale === 'zh' ? '覆盖窗口' : 'Coverage window'} · {timelineLabel(artifact.windowKind, locale)}/{timelineLabel(artifact.status, locale)} ·{' '}
      {artifact.startSeq}–{artifact.endSeq} → {artifact.scanThroughSeq}
      {partialOrdinal} · {result} · {timelineLabel(artifact.boundaryDecision, locale)}{' '}
      {timelineLabel(artifact.boundaryReasonCode ?? artifact.resultReasonCode, locale)}
    </p>
  );
}

function InspectableWorkshopArtifactRow({ artifact, locale }: { artifact: Exclude<WorkshopArtifact, WorkshopTimelineArtifact>; locale: 'en' | 'zh' }) {
  const { openInspector } = useInspector();
  switch (artifact.kind) {
    case 'MODEL_CALL':
      return (
        <p>
          {locale === 'zh' ? '模型调用' : 'Model call'} · {artifact.callKind}/{artifact.modelPurpose} · {artifact.outcome} · {artifact.durationMs}ms ·{' '}
          {artifact.consolidationJudgment === null ? '' : `${artifact.consolidationJudgment.decision}/${artifact.consolidationJudgment.reasonCode} · `}
          {locale === 'zh' ? '轮次' : 'Round'} {artifact.roundNo} · HTTP attempt {artifact.attempt} · {artifact.modelProfileFingerprint ?? '—'} · tokens{' '}
          {artifact.inputTokenCount ?? '—'}/{artifact.outputTokenCount ?? '—'} ({artifact.usageCompleteness}) · cost {artifact.costMicrounits ?? '—'} μ
        </p>
      );
    case 'INTERPRETATION':
      return (
        <p>
          {locale === 'zh' ? '解释' : 'Interpretation'} · {artifact.proposedType} · {boundedValue(artifact.applicabilitySummary)} ·{' '}
          {Math.round(artifact.confidence * 100)}% · {artifact.allowedInfluence.join(', ')} · {JSON.stringify(artifact.temporalValidity)} ·{' '}
          {artifact.assertionStatus} · {boundedValue(artifact.rationaleSummary)}
        </p>
      );
    case 'PROPOSAL':
      return (
        <div>
          <p>
            {locale === 'zh' ? '提案' : 'Proposal'} · {artifact.type} · {boundedValue(artifact.statement)} · {boundedValue(artifact.applicabilitySummary)} ·{' '}
            {artifact.allowedInfluence.join(', ')} · {JSON.stringify(artifact.temporalValidity)} · uncertainty {artifact.uncertainty} · {artifact.disposition}
          </p>
          <JudgmentStandardProposalAssessment artifact={artifact} locale={locale} />
          <div className={inspector.linkList}>
            {artifact.evidenceSpans.map((span, index) => {
              const sourceId = span.sourceId;
              return sourceId === null ? (
                <small key={span.evidenceSpanId}>{span.evidenceSpanId}</small>
              ) : (
                <button
                  type="button"
                  key={span.evidenceSpanId}
                  onClick={(event) =>
                    openInspector(
                      {
                        kind: 'source',
                        id: sourceId,
                        evidenceSpanId: span.evidenceSpanId,
                      },
                      event.currentTarget,
                      pathForRoute('sources'),
                    )
                  }
                >
                  {t('workshopOpenEvidenceSpan', locale).replace('{index}', String(index + 1))}
                  <small>{span.evidenceSpanId}</small>
                </button>
              );
            })}
          </div>
        </div>
      );
    case 'RELATION_CANDIDATE': {
      const from = `${artifact.fromCognitionId ?? '—'}@${artifact.fromRevisionId ?? '—'}`;
      return (
        <p>
          {locale === 'zh' ? '关系候选' : 'Relation candidate'} · {artifact.relationType} · {from} → {artifact.toCognitionId}@{artifact.toRevisionId} ·{' '}
          {artifact.state} · {Math.round(artifact.confidence * 100)}% · {boundedValue(artifact.explanation)}
        </p>
      );
    }
    case 'ADMISSION':
      return (
        <p>
          {locale === 'zh' ? '准入' : 'Admission'} · {artifact.decision} · {artifact.reasonCode} · {boundedValue(artifact.explanation)}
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
  const [organization, setOrganization] = useState<Awaited<ReturnType<typeof workshopClient.cognitionOrganization>> | null>(null);
  const [topicName, setTopicName] = useState('');
  const [collectionName, setCollectionName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const topicRequestId = useRef<string | null>(null);
  const collectionRequestId = useRef<string | null>(null);
  const organizationEpoch = useRef(0);
  const organizationCommandPending = useRef(false);
  const [catalogKind, setCatalogKind] = useState<'TOPICS' | 'SUGGESTED_TOPICS' | 'COLLECTIONS'>('TOPICS');
  const [catalogCursor, setCatalogCursor] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof workshopClient.organizationCatalog>> | null>(null);
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [selectedOrganizationId, setSelectedOrganizationId] = useState('');
  const [suggestedName, setSuggestedName] = useState('');
  const [collectionEditName, setCollectionEditName] = useState('');
  const [childCollectionId, setChildCollectionId] = useState('');
  const [childCatalogCursor, setChildCatalogCursor] = useState<string | null>(null);
  const [childCatalog, setChildCatalog] = useState<Awaited<ReturnType<typeof workshopClient.organizationCatalog>> | null>(null);
  const [relationCursor, setRelationCursor] = useState<string | null>(null);
  const [collectionDetail, setCollectionDetail] = useState<Awaited<ReturnType<typeof hiveClient.cognitionMocNode>> | null>(null);

  useEffect(() => {
    void cognitionId;
    void catalogRefresh;
    const controller = new AbortController();
    setChildCatalog(null);
    setChildCollectionId('');
    if (catalogKind === 'COLLECTIONS' && selectedOrganizationId !== '') {
      void workshopClient.organizationCatalog({ kind: 'COLLECTIONS', cursor: childCatalogCursor ?? undefined }, controller.signal).then(
        (page) => {
          if (!controller.signal.aborted) setChildCatalog(page);
        },
        (failure) => {
          if (!controller.signal.aborted) setError(failure);
        },
      );
    }
    return () => controller.abort();
  }, [cognitionId, catalogKind, selectedOrganizationId, childCatalogCursor, catalogRefresh]);

  useEffect(() => {
    void cognitionId;
    void catalogRefresh;
    const controller = new AbortController();
    setCollectionDetail(null);
    if (catalogKind === 'COLLECTIONS' && selectedOrganizationId !== '') {
      void hiveClient.cognitionMocNode('COLLECTION', selectedOrganizationId, { collectionRelationCursor: relationCursor ?? undefined }, controller.signal).then(
        (detail) => {
          if (!controller.signal.aborted) setCollectionDetail(detail);
        },
        (failure) => {
          if (!controller.signal.aborted) setError(failure);
        },
      );
    }
    return () => controller.abort();
  }, [cognitionId, catalogKind, selectedOrganizationId, relationCursor, catalogRefresh]);

  useEffect(() => {
    void cognitionId;
    void catalogRefresh;
    const controller = new AbortController();
    setCatalog(null);
    void workshopClient.organizationCatalog({ kind: catalogKind, cursor: catalogCursor ?? undefined }, controller.signal).then(
      (page) => {
        if (controller.signal.aborted) return;
        setCatalog(page);
        setSelectedOrganizationId((current) =>
          page.topics.some((topic) => topic.topicId === current) || page.collections.some((collection) => collection.collectionId === current) ? current : '',
        );
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [cognitionId, catalogKind, catalogCursor, catalogRefresh]);

  useEffect(() => {
    const controller = new AbortController();
    organizationEpoch.current += 1;
    organizationCommandPending.current = false;
    setBusy(false);
    setOrganization(null);
    setError(null);
    topicRequestId.current = null;
    collectionRequestId.current = null;
    setTopicName('');
    setCollectionName('');
    void workshopClient.cognitionOrganization(cognitionId, {}, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setOrganization(value);
      },
      (failure) => !controller.signal.aborted && setError(failure),
    );
    return () => {
      organizationEpoch.current += 1;
      controller.abort();
    };
  }, [cognitionId]);

  const command = async (operation: () => Promise<unknown>): Promise<boolean> => {
    if (organizationCommandPending.current) return false;
    const epoch = organizationEpoch.current;
    organizationCommandPending.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
      if (epoch !== organizationEpoch.current) return false;
      const next = await workshopClient.cognitionOrganization(cognitionId);
      if (epoch !== organizationEpoch.current) return false;
      setOrganization(next);
      setRelationCursor(null);
      setCatalogCursor(null);
      setCatalogRefresh((revision) => revision + 1);
      return true;
    } catch (failure) {
      if (epoch === organizationEpoch.current) setError(failure);
      return false;
    } finally {
      if (epoch === organizationEpoch.current) {
        organizationCommandPending.current = false;
        setBusy(false);
      }
    }
  };
  const createTopic = (event: FormEvent) => {
    event.preventDefault();
    const displayName = topicName.trim();
    if (displayName === '') return;
    topicRequestId.current ??= crypto.randomUUID();
    void command(() => workshopClient.createTopic(cognitionId, displayName, topicRequestId.current!)).then((succeeded) => {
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
    void command(() => workshopClient.createCollection(cognitionId, displayName, collectionRequestId.current!)).then((succeeded) => {
      if (!succeeded) return;
      collectionRequestId.current = null;
      setCollectionName('');
    });
  };
  const loadMore = async () => {
    if (organizationCommandPending.current || organization === null || organization.nextCursor === null) return;
    const epoch = organizationEpoch.current;
    organizationCommandPending.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await workshopClient.cognitionOrganization(cognitionId, {
        cursor: organization.nextCursor,
      });
      if (epoch !== organizationEpoch.current) return;
      setOrganization((current) =>
        current === null
          ? next
          : {
              cognitionId: current.cognitionId,
              topics: [...current.topics, ...next.topics],
              collections: [...current.collections, ...next.collections],
              deliveryExceptions: [...current.deliveryExceptions, ...next.deliveryExceptions],
              nextCursor: next.nextCursor,
            },
      );
    } catch (failure) {
      if (epoch === organizationEpoch.current) setError(failure);
    } finally {
      if (epoch === organizationEpoch.current) {
        organizationCommandPending.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <section>
      <h3>{locale === 'zh' ? '整理与投递' : 'Organization and delivery'}</h3>
      {organization === null ? (
        <p>{locale === 'zh' ? '正在读取整理信息…' : 'Loading organization…'}</p>
      ) : (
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
                {locale === 'zh' ? '新建主题并加入' : 'Create and join topic'}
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
                {locale === 'zh' ? '新建集合并加入' : 'Create and join collection'}
              </button>
              {organization.collections.map((collection) => (
                <button
                  type="button"
                  key={collection.collectionId}
                  disabled={busy}
                  onClick={() => void command(() => workshopClient.removeCollection(cognitionId, collection.collectionId))}
                >
                  {collection.displayName} ×
                </button>
              ))}
            </div>
          </form>
          <div className={inspector.dialogForm}>
            <label htmlFor={`organization-kind-${cognitionId}`}>{locale === 'zh' ? '选择已有整理项' : 'Choose an existing organization'}</label>
            <select
              id={`organization-kind-${cognitionId}`}
              value={catalogKind}
              disabled={busy}
              onChange={(event) => {
                setCatalogKind(event.target.value as typeof catalogKind);
                setCatalogCursor(null);
                setSelectedOrganizationId('');
                setRelationCursor(null);
              }}
            >
              <option value="TOPICS">{locale === 'zh' ? '已有主题' : 'Existing topics'}</option>
              <option value="COLLECTIONS">{locale === 'zh' ? '已有集合' : 'Existing collections'}</option>
              <option value="SUGGESTED_TOPICS">{locale === 'zh' ? '待确认主题建议' : 'Topic suggestions to review'}</option>
            </select>
            <select
              aria-label={locale === 'zh' ? '整理项' : 'Organization'}
              value={selectedOrganizationId}
              disabled={busy || catalog === null}
              onChange={(event) => {
                setSelectedOrganizationId(event.target.value);
                setRelationCursor(null);
                setChildCollectionId('');
                setChildCatalogCursor(null);
                setSuggestedName(catalog?.topics.find((topic) => topic.topicId === event.target.value)?.displayName ?? '');
                setCollectionEditName(catalog?.collections.find((collection) => collection.collectionId === event.target.value)?.displayName ?? '');
              }}
            >
              <option value="">{locale === 'zh' ? '请选择' : 'Select an item'}</option>
              {catalog?.topics.map((topic) => (
                <option key={topic.topicId} value={topic.topicId}>
                  {topic.displayName}
                </option>
              ))}
              {catalog?.collections.map((collection) => (
                <option key={collection.collectionId} value={collection.collectionId}>
                  {collection.displayName}
                </option>
              ))}
            </select>
            {catalogKind === 'SUGGESTED_TOPICS' ? (
              <>
                <label htmlFor={`suggested-topic-${cognitionId}`}>{locale === 'zh' ? '确认或修正名称' : 'Confirm or correct the name'}</label>
                <input
                  id={`suggested-topic-${cognitionId}`}
                  value={suggestedName}
                  disabled={busy || selectedOrganizationId === ''}
                  onChange={(event) => setSuggestedName(event.target.value)}
                />
                <button
                  type="button"
                  disabled={busy || selectedOrganizationId === '' || suggestedName.trim() === ''}
                  onClick={() => void command(() => workshopClient.confirmTopic(selectedOrganizationId, suggestedName))}
                >
                  {locale === 'zh' ? '确认主题' : 'Confirm topic'}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy || selectedOrganizationId === ''}
                onClick={() =>
                  void command(() =>
                    catalogKind === 'TOPICS'
                      ? workshopClient.addTopic(cognitionId, selectedOrganizationId)
                      : workshopClient.addCollection(cognitionId, selectedOrganizationId),
                  )
                }
              >
                {locale === 'zh' ? '加入所选整理项' : 'Join selected organization'}
              </button>
            )}
            {catalogKind === 'COLLECTIONS' && selectedOrganizationId !== '' && catalog !== null ? (
              <>
                <label htmlFor={`rename-collection-${cognitionId}`}>{locale === 'zh' ? '集合名称' : 'Collection name'}</label>
                <input
                  id={`rename-collection-${cognitionId}`}
                  value={collectionEditName}
                  disabled={busy}
                  onChange={(event) => setCollectionEditName(event.target.value)}
                />
                <button
                  type="button"
                  disabled={busy || collectionEditName.trim() === ''}
                  onClick={() => void command(() => workshopClient.renameCollection(selectedOrganizationId, collectionEditName))}
                >
                  {locale === 'zh' ? '保存名称' : 'Save name'}
                </button>
                <label htmlFor={`child-collection-${cognitionId}`}>{locale === 'zh' ? '添加子集合' : 'Add child collection'}</label>
                <select
                  id={`child-collection-${cognitionId}`}
                  value={childCollectionId}
                  disabled={busy || childCatalog === null}
                  onChange={(event) => setChildCollectionId(event.target.value)}
                >
                  <option value="">{locale === 'zh' ? '请选择' : 'Select a collection'}</option>
                  {childCatalog?.collections
                    .filter((collection) => collection.collectionId !== selectedOrganizationId)
                    .map((collection) => (
                      <option key={collection.collectionId} value={collection.collectionId}>
                        {collection.displayName}
                      </option>
                    ))}
                </select>
                <button type="button" disabled={busy || childCatalog?.nextCursor == null} onClick={() => setChildCatalogCursor(childCatalog!.nextCursor)}>
                  {locale === 'zh' ? '下一页可选子集合' : 'Next child collections page'}
                </button>
                <button type="button" disabled={busy || childCatalogCursor === null} onClick={() => setChildCatalogCursor(null)}>
                  {locale === 'zh' ? '返回子集合首页' : 'First child collections page'}
                </button>
                <button
                  type="button"
                  disabled={busy || childCollectionId === ''}
                  onClick={() => void command(() => workshopClient.nestCollection(selectedOrganizationId, childCollectionId))}
                >
                  {locale === 'zh' ? '嵌套集合' : 'Nest collection'}
                </button>
                {collectionDetail === null ? (
                  <p>{locale === 'zh' ? '正在读取集合关系…' : 'Loading collection relations…'}</p>
                ) : (
                  <>
                    {collectionDetail.readModel.readiness !== 'CURRENT' ? (
                      <p role="status">{locale === 'zh' ? '集合关系正在同步，请刷新后核对。' : 'Collection relations are updating. Refresh to verify.'}</p>
                    ) : null}
                    {collectionDetail.collectionRelations.rows.map((relation) => (
                      <div key={`${relation.direction}:${relation.collectionId}`}>
                        <span>
                          {relation.direction === 'PARENT' ? (locale === 'zh' ? '父集合：' : 'Parent: ') : locale === 'zh' ? '子集合：' : 'Child: '}
                          {relation.displayName}
                        </span>
                        <button
                          type="button"
                          disabled={busy || collectionDetail.readModel.readiness !== 'CURRENT'}
                          onClick={() =>
                            void command(() =>
                              relation.direction === 'PARENT'
                                ? workshopClient.unnestCollection(relation.collectionId, selectedOrganizationId)
                                : workshopClient.unnestCollection(selectedOrganizationId, relation.collectionId),
                            )
                          }
                        >
                          {locale === 'zh' ? '解除嵌套' : 'Unnest'}
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      disabled={busy || collectionDetail.collectionRelations.nextCursor === null}
                      onClick={() => setRelationCursor(collectionDetail.collectionRelations.nextCursor)}
                    >
                      {locale === 'zh' ? '下一页关系' : 'Next relations page'}
                    </button>
                  </>
                )}
                <button type="button" disabled={busy} onClick={() => void command(() => workshopClient.deleteCollection(selectedOrganizationId))}>
                  {locale === 'zh' ? '删除集合（保留认知内容）' : 'Delete collection (keep cognition content)'}
                </button>
              </>
            ) : null}
            {catalog === null ? (
              <p>{locale === 'zh' ? '正在读取…' : 'Loading…'}</p>
            ) : (
              <p>{locale === 'zh' ? '显示当前页，列表可能随其他操作变化。' : 'Showing the current page; other changes may update the list.'}</p>
            )}
            <div className={inspector.actionRow}>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setCatalogCursor(null);
                  setCatalogRefresh((revision) => revision + 1);
                }}
              >
                {locale === 'zh' ? '刷新列表' : 'Refresh list'}
              </button>
              <button type="button" disabled={busy || catalog?.nextCursor == null} onClick={() => setCatalogCursor(catalog!.nextCursor)}>
                {locale === 'zh' ? '下一页' : 'Next page'}
              </button>
            </div>
          </div>
          {agents.map((agent) => {
            const loadedDecision = organization.deliveryExceptions.find((entry) => entry.agentRegistrationId === agent.agentRegistrationId)?.decision;
            const decision = loadedDecision ?? (organization.nextCursor === null ? 'INHERIT' : 'NOT_LOADED');
            return (
              <label key={agent.agentRegistrationId}>
                {agent.displayName}
                <select
                  value={decision}
                  disabled={busy || decision === 'NOT_LOADED'}
                  onChange={(event) =>
                    void command(() =>
                      workshopClient.setDeliveryException(cognitionId, agent.agentRegistrationId, event.target.value as 'INHERIT' | 'ALLOW' | 'DENY'),
                    )
                  }
                >
                  {decision === 'NOT_LOADED' ? (
                    <option value="NOT_LOADED">{locale === 'zh' ? '请先加载剩余整理项' : 'Load remaining organization items first'}</option>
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
