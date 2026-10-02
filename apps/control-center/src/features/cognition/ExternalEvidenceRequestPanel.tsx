import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  JudgmentStandardViewResponse,
  ExternalEvidenceRequestResponse,
  JudgmentEvidenceProgress,
  ExternalEvidenceSearchOperationResponse,
  ExternalEvidenceSearchResultsResponse,
} from '@sapilume/core/control-center/judgment-contract';
import { judgmentClient } from '../../api/judgment-client';
import { commandErrorText } from '../../api/command-error';
import type { Locale } from '../../i18n';
import styles from './external-evidence-request.module.css';
import { EXTERNAL_EVIDENCE_OPERATION_REASONS } from './external-evidence-operation-reasons';

const copy = {
  zh: {
    title: '准备公开证据查询',
    intro:
      '先保存本地缺口与查询计划；只有预算、授权和配置全部通过后，再由你单独开始搜索。公开问题可能发给 Tavily；请勿包含姓名、私有路径、会话内容或内部代号。',
    requirement: '要补的条件',
    request: '你的明确请求（原文保存）',
    requestHint: '例如：请查找这个条件的外部证据或反证。',
    question: '最小公开问题（将单独保存在 Cognition）',
    approval: '我确认这个问题可公开发送，且不含私人内容',
    submit: '只准备本地查询',
    prepared: '本地查询已准备；没有发送请求，也没有产生费用。',
    existing: '已保存的当前缺口查询（不是当前表单草稿）',
    viewSaved: '查看已保存的查询',
    noSaved: '这个条件目前没有可读的查询计划。',
    deliveredCount: '当前版本已交付的不同判断情境',
    fidelity: '交付证明：handoff / render',
    nextCheckpoint: '下一次本地检查点',
    noMoreCheckpoints: '当前版本没有更多自动检查点',
    checkpoint: '检查点',
    summary: '摘要：支持 / 挑战 / 未知',
    coverage: '条件覆盖',
    coverageStates: { COVERED: '已覆盖', PARTIAL: '部分覆盖', UNKNOWN: '未知' },
    checkpointResults: {
      PRECHECK_RECORDED: '本地预检查已记录',
      NO_MATERIAL_EVIDENCE_CHANGE: '证据没有实质变化',
      PUBLIC_QUERY_APPROVAL_REQUIRED: '需要确认公开查询',
      SEARCH_PLANNED: '已规划搜索',
      SEARCH_EXHAUSTED_UNRESOLVED: '搜索已用尽，缺口仍未解决',
    },
    causeUser: '原因：用户明确请求',
    causeAutomatic: '原因：自动检查点',
    automaticQuestion: '检查点的公开问题（请自行填写，不要粘贴私人内容）',
    automaticSubmit: '确认检查点查询',
    viewCheckpoint: '查看此检查点的查询',
    budget: '最坏预算：2 次 Basic 查询 / 2 credits，最多 5 次抓取',
    feeEstimate: '费用预估',
    feeUnknown: '未知',
    fetchedGroups: '当时已抓取的独立来源组',
    fetchedPolicy: '抓取时：公开可读摘录',
    bytesUnknown: '抓取字节上限待授权',
    unknown: '提供方余额、产品剩余额度、费用及可信重置时间未知；当前不具备外发资格。',
    admitted: '当前授权、提供方额度与产品预算允许开始；实际发送前仍会原子复核全部安全条件。',
    start: '开始公开证据搜索',
    refresh: '刷新搜索状态',
    operation: '搜索状态',
    gap: '证据缺口',
    gapStates: {
      OPEN: '待核实',
      PARTIALLY_ADDRESSED: '部分补充',
      ADDRESSED: '已取得符合要求的资料',
      CLOSED_UNRESOLVED: '搜索结束，仍无合格资料',
      INVALIDATED: '已失效',
    },
    denials: '准入原因',
    reasons: {
      P5_DISABLED: 'P5 未启用',
      AUTOMATIC_SEARCH_DISABLED: '自动搜索未启用',
      PROFILE_MISSING: '缺少 Tavily 配置',
      PROFILE_DISABLED: 'Tavily 配置未启用',
      CREDENTIAL_MISSING: '缺少可用 API key',
      AUTHORIZATION_MISSING: '缺少有效外部搜索授权',
      AUTHORIZATION_STALE: '授权与当前配置不匹配或已过期',
      GAP_SCOPE_DENIED: '授权不覆盖此缺口类型',
      REQUIREMENT_NOT_PUBLIC_SEARCHABLE: '此证据要求不接受公开网页作为来源',
      SEARCH_GRANT_DENIED: '查询用途未授权',
      MODEL_PROFILE_MISSING: '需先启用认知模型以判断网页证据相关性',
      MODEL_RELEVANCE_GRANT_DENIED: '网页证据关联判断的模型用途未授权',
      FETCH_GRANT_DENIED: '公开网页抓取用途未授权',
      GAP_NOT_OPEN: '缺口或计划已失效',
      CAUSAL_DEPTH_LIMIT: '超过自动搜索因果深度',
      CAUSAL_ROOT_SEND_LIMIT: '同一求证问题的两次搜索额度已用尽',
      PUBLIC_QUERY_BASIS_DENIED: '公开依据或持续工作选择已失效，需要检查来源与授权',
      PROVIDER_ALLOWANCE_UNVERIFIED: '提供方余额未核实',
      PROVIDER_ALLOWANCE_EXHAUSTED: '已核实的提供方额度不足',
      PRODUCT_BUDGET_UNAVAILABLE: '产品预算尚未启用',
      SEARCH_CIRCUIT_OPEN: '搜索通道暂不可用，等待可信重置或修复配置',
    },
    states: {
      QUEUED: '等待执行',
      SEARCHING: '正在搜索',
      FETCHING: '正在安全抓取',
      RECONCILING: '正在核对未确定发送',
      COMPLETED: '执行完成',
      PARTIAL: '部分完成',
      FAILED: '执行失败',
      CANCELLED: '已取消',
      INVALIDATED: '已失效',
    },
    waitReason: '等待原因',
    terminalReason: '执行原因',
    otherReason: '当前原因无法在此解释，请查看诊断记录。',
    waitReasons: {
      PROVIDER_RATE_LIMITED: '提供方要求稍后重试',
      ALL_QUOTA_POOLS_EXHAUSTED: '已核实的提供方额度池均已用尽，等待额度恢复',
      PRODUCT_BUDGET_EXHAUSTED: '产品搜索预算已用尽，等待预算恢复',
    },
    operationReasons: EXTERNAL_EVIDENCE_OPERATION_REASONS.zh,
  },
  en: {
    title: 'Prepare a public evidence query',
    intro:
      'First save a local gap and query plan. You start the search separately only after budget, authorization and profile checks pass. ' +
      'The public question may go to Tavily. Exclude names, private paths, session content and internal codes.',
    requirement: 'Evidence requirement',
    request: 'Your explicit request (saved exactly)',
    requestHint: 'For example: Please search external evidence or counterevidence for this requirement.',
    question: 'Minimal public question (stored only in Cognition)',
    approval: 'I confirm this question can be sent publicly and contains no private content',
    submit: 'Prepare locally only',
    prepared: 'Local query prepared; no request was sent and no charge occurred.',
    existing: 'Saved current-gap query (not a preview of this draft)',
    viewSaved: 'View saved query',
    noSaved: 'No current query plan is readable for this requirement.',
    deliveredCount: 'Distinct delivered decision situations for this revision',
    fidelity: 'Delivery receipts: handoff / render',
    nextCheckpoint: 'Next local checkpoint',
    noMoreCheckpoints: 'No more automatic checkpoints for this revision',
    checkpoint: 'Checkpoint',
    summary: 'Summary: positive / negative / unknown',
    coverage: 'Requirement coverage',
    coverageStates: { COVERED: 'covered', PARTIAL: 'partial', UNKNOWN: 'unknown' },
    checkpointResults: {
      PRECHECK_RECORDED: 'Local precheck recorded',
      NO_MATERIAL_EVIDENCE_CHANGE: 'No material evidence change',
      PUBLIC_QUERY_APPROVAL_REQUIRED: 'Public query approval required',
      SEARCH_PLANNED: 'Search planned',
      SEARCH_EXHAUSTED_UNRESOLVED: 'Search exhausted; gap unresolved',
    },
    causeUser: 'Cause: explicit user request',
    causeAutomatic: 'Cause: automatic checkpoint',
    automaticQuestion: 'Public question for this checkpoint (write it yourself; exclude private content)',
    automaticSubmit: 'Confirm checkpoint query',
    viewCheckpoint: 'View this checkpoint query',
    budget: 'Worst case: 2 Basic requests / 2 credits, up to 5 fetches',
    feeEstimate: 'Fee estimate',
    feeUnknown: 'unknown',
    fetchedGroups: 'Independent fetched source groups',
    fetchedPolicy: 'At fetch: public readable excerpt',
    bytesUnknown: 'fetch byte limit awaits authorization',
    unknown: 'Provider and product balances, cost and trusted reset are unknown; sending is not admitted.',
    admitted: 'Current authorization, provider allowance and product budget admit starting; every safety condition is checked atomically again before send.',
    start: 'Start public evidence search',
    refresh: 'Refresh search status',
    operation: 'Search status',
    gap: 'Evidence gap',
    gapStates: {
      OPEN: 'Open',
      PARTIALLY_ADDRESSED: 'Partially addressed',
      ADDRESSED: 'Qualifying material found',
      CLOSED_UNRESOLVED: 'Search ended without qualifying material',
      INVALIDATED: 'Invalidated',
    },
    denials: 'Admission reasons',
    reasons: {
      P5_DISABLED: 'P5 is off',
      AUTOMATIC_SEARCH_DISABLED: 'Automatic search is off',
      PROFILE_MISSING: 'Tavily profile is missing',
      PROFILE_DISABLED: 'Tavily profile is disabled',
      CREDENTIAL_MISSING: 'No ready API key',
      AUTHORIZATION_MISSING: 'No active search authorization',
      AUTHORIZATION_STALE: 'Authorization is stale or expired',
      GAP_SCOPE_DENIED: 'This gap kind is outside the approved scope',
      REQUIREMENT_NOT_PUBLIC_SEARCHABLE: 'This evidence requirement cannot be addressed by public web sources',
      SEARCH_GRANT_DENIED: 'Search use is not authorized',
      MODEL_PROFILE_MISSING: 'An active cognition model is required to assess Web evidence',
      MODEL_RELEVANCE_GRANT_DENIED: 'Model use for Web evidence relevance is not authorized',
      FETCH_GRANT_DENIED: 'Public fetch use is not authorized',
      GAP_NOT_OPEN: 'The gap or plan is stale',
      CAUSAL_DEPTH_LIMIT: 'Automatic search depth exceeded',
      CAUSAL_ROOT_SEND_LIMIT: 'The two searches for this evidence question have been used',
      PUBLIC_QUERY_BASIS_DENIED: 'The public basis or continuous-work choice is no longer current',
      PROVIDER_ALLOWANCE_UNVERIFIED: 'Provider allowance is unverified',
      PROVIDER_ALLOWANCE_EXHAUSTED: 'Verified provider allowance is insufficient',
      PRODUCT_BUDGET_UNAVAILABLE: 'Product budget is not active',
      SEARCH_CIRCUIT_OPEN: 'Search is paused until a trusted reset or profile repair',
    },
    states: {
      QUEUED: 'Queued',
      SEARCHING: 'Searching',
      FETCHING: 'Fetching safely',
      RECONCILING: 'Reconciling an uncertain send',
      COMPLETED: 'Execution completed',
      PARTIAL: 'Partially completed',
      FAILED: 'Execution failed',
      CANCELLED: 'Cancelled',
      INVALIDATED: 'Invalidated',
    },
    waitReason: 'Waiting reason',
    terminalReason: 'Execution reason',
    otherReason: 'The reason cannot be explained here; check diagnostics for details.',
    waitReasons: {
      PROVIDER_RATE_LIMITED: 'Provider requested a later retry',
      ALL_QUOTA_POOLS_EXHAUSTED: 'All verified provider quota pools are exhausted; waiting for renewal',
      PRODUCT_BUDGET_EXHAUSTED: 'Product search budget is exhausted; waiting for renewal',
    },
    operationReasons: EXTERNAL_EVIDENCE_OPERATION_REASONS.en,
  },
} as const;

function operationReasonText(reason: string, locale: Locale): string {
  const labels: Readonly<Record<string, string>> = copy[locale].operationReasons;
  const httpStatus = /^HTTP_(\d{3})$/u.exec(reason)?.[1];
  return (
    labels[reason] ??
    (httpStatus === undefined ? copy[locale].otherReason : locale === 'zh' ? `网站返回 HTTP ${httpStatus}` : `Website returned HTTP ${httpStatus}`)
  );
}

function ProgressDetails({ progress, locale }: { readonly progress: JudgmentEvidenceProgress; readonly locale: Locale }) {
  const labels = copy[locale];
  return (
    <div>
      <p>
        {labels.deliveredCount}: {progress.distinctSituationCount}
      </p>
      <p>
        {labels.fidelity}: {progress.handoffOnlyCount} / {progress.renderedCount}
      </p>
      <p>
        {labels.nextCheckpoint}: {progress.nextCheckpointOrdinal ?? labels.noMoreCheckpoints}
      </p>
      {progress.checkpoints.map((checkpoint) => (
        <p key={checkpoint.ordinal}>
          {labels.checkpoint} {checkpoint.ordinal}:{' '}
          {checkpoint.publicQuery?.state === 'PREPARED' ? labels.prepared : labels.checkpointResults[checkpoint.result]}
          {checkpoint.summary === null ? null : (
            <>
              {' · '}
              {labels.summary}: {checkpoint.summary.positiveCount} / {checkpoint.summary.negativeCount} / {checkpoint.summary.unknownCount}
              {' · '}
              {labels.coverage}: {checkpoint.summary.coverageBitmap.map((state) => labels.coverageStates[state]).join(' / ')}
            </>
          )}
        </p>
      ))}
    </div>
  );
}

function PlanDetails({
  result,
  locale,
  prepared,
  operation,
  results,
  pending,
  onStart,
  onRefresh,
}: {
  readonly result: ExternalEvidenceRequestResponse;
  readonly locale: Locale;
  readonly prepared: boolean;
  readonly operation: ExternalEvidenceSearchOperationResponse | null;
  readonly results: ExternalEvidenceSearchResultsResponse;
  readonly pending: boolean;
  readonly onStart: () => void;
  readonly onRefresh: () => void;
}) {
  const labels = copy[locale];
  const fetchedGroups = new Set(results.filter((item) => item.fetchState === 'FETCHED').map((item) => item.provenanceGroupKey)).size;
  return (
    <div role={prepared ? 'status' : undefined}>
      <p>{prepared && operation === null ? labels.prepared : labels.existing}</p>
      <p>{result.plan.checkpointOrdinal === null ? labels.causeUser : `${labels.causeAutomatic} ${result.plan.checkpointOrdinal}`}</p>
      {result.plan.acceptance?.mode === 'PUBLIC_ENVELOPE' ? (
        <p>
          {locale === 'zh'
            ? '此查询使用你在持续工作中选择的公开范围；每个术语均来自已准入网页或明确许可公开的原文片段。'
            : 'This query uses your continuous-work public scope. Its terms come from admitted web content or passages explicitly approved for disclosure.'}
        </p>
      ) : null}
      {result.plan.rounds.map((round) => (
        <p key={round.ordinal}>
          {locale === 'zh' ? `第${round.ordinal}轮公开问题` : `Round ${round.ordinal} public question`}: {round.publicQuestion}
        </p>
      ))}
      <p>
        {labels.gap}: {labels.gapStates[result.gap.state]}
      </p>
      <p>POST https://api.tavily.com/search</p>
      <p>
        {labels.budget};{' '}
        {result.admission.quote.maxFetchBytes === null
          ? labels.bytesUnknown
          : `${result.admission.quote.maxFetchBytes.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')} bytes`}
        .
      </p>
      <p>{result.admission.status === 'ADMITTED' ? labels.admitted : labels.unknown}</p>
      <p>
        {labels.feeEstimate}:{' '}
        {result.admission.quote.maximumKnownCostUsd === null
          ? labels.feeUnknown
          : `${result.admission.quote.maximumKnownCostUsd.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')} USD`}
      </p>
      {result.admission.denialReasons.length === 0 ? null : (
        <p>
          {labels.denials}: {result.admission.denialReasons.map((reason) => labels.reasons[reason]).join(locale === 'zh' ? '、' : '; ')}
        </p>
      )}
      {operation === null ? (
        <button type="button" disabled={pending || result.admission.status !== 'ADMITTED'} onClick={onStart}>
          {labels.start}
        </button>
      ) : (
        <div role="status">
          <p>
            {labels.operation}: {labels.states[operation.status]}
          </p>
          <p>
            {locale === 'zh' ? '查询发送' : 'Search sends'} {operation.sendIntentCount}/2 · {locale === 'zh' ? '结果元数据' : 'Result metadata'}{' '}
            {operation.metadataResultCount} · {locale === 'zh' ? '抓取' : 'Fetches'} {operation.fetchCount}/5 ·{' '}
            {locale === 'zh' ? '可读来源' : 'Readable Sources'} {operation.readableSourceCount}
          </p>
          {operation.waitReason === null ? null : (
            <p>
              {labels.waitReason}: {labels.waitReasons[operation.waitReason]}
            </p>
          )}
          {operation.terminalReason === null ? null : (
            <p>
              {labels.terminalReason}: {operationReasonText(operation.terminalReason, locale)}
            </p>
          )}
          <p>{locale === 'zh' ? '执行状态不等于证据缺口已解决。' : 'Execution status does not mean the evidence gap is resolved.'}</p>
          <p>
            {labels.fetchedGroups}: {fetchedGroups}
          </p>
          {results.length === 0 ? null : (
            <ul aria-label={locale === 'zh' ? '搜索结果与当时抓取状态' : 'Search results and fetch receipts'}>
              {results.map((item) => (
                <li key={item.resultId}>
                  {item.title || item.canonicalUrl} · {item.canonicalUrl} ·{' '}
                  {locale === 'zh'
                    ? { NOT_ATTEMPTED: '未抓取', FETCHED: '当时抓取成功', REJECTED: '已拒绝', FAILED: '抓取失败' }[item.fetchState]
                    : { NOT_ATTEMPTED: 'not fetched', FETCHED: 'fetched at execution', REJECTED: 'rejected', FAILED: 'fetch failed' }[item.fetchState]}
                  {item.rejectionReason === null ? null : ` (${operationReasonText(item.rejectionReason, locale)})`}
                  {item.fetchState === 'FETCHED' ? ` · ${labels.fetchedPolicy}` : null}
                </li>
              ))}
            </ul>
          )}
          <button type="button" disabled={pending} onClick={onRefresh}>
            {labels.refresh}
          </button>
        </div>
      )}
      <code>{result.gap.gapId}</code>
    </div>
  );
}

type PublicQueryTarget = NonNullable<JudgmentEvidenceProgress['checkpoints'][number]['publicQuery']>;

function AutomaticQueryConfirmation({
  standard,
  target,
  locale,
  onPrepared,
}: {
  readonly standard: JudgmentStandardViewResponse;
  readonly target: PublicQueryTarget;
  readonly locale: Locale;
  readonly onPrepared: (result: ExternalEvidenceRequestResponse) => void;
}) {
  const labels = copy[locale];
  const [question, setQuestion] = useState('');
  const [approved, setApproved] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const command = useRef<{ id: string; question: string } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!approved || pending) return;
    if (command.current?.question !== question) command.current = { id: crypto.randomUUID(), question };
    setPending(true);
    setError('');
    try {
      const preconditions = await judgmentClient.externalSearchPreconditions();
      const result = await judgmentClient.confirmAutomaticExternalEvidenceQuery({
        commandId: command.current.id,
        cognitionId: standard.cognitionId,
        expectedRevisionId: standard.revisionId,
        checkpointId: target.checkpointId,
        gapId: target.gapId,
        gapGeneration: target.gapGeneration,
        publicQuestion: question,
        publicQuestionPubliclyApproved: true,
        expectedP5Revision: preconditions.p5Revision,
        expectedDataPermissionGeneration: preconditions.dataPermissionGeneration,
        expectedDeletionGeneration: preconditions.deletionGeneration,
        expectedRestoreEpoch: preconditions.restoreEpoch,
      });
      onPrepared(result);
    } catch (failure) {
      setError(commandErrorText(failure, locale, { recovery: 'IDEMPOTENT_RECEIPT' }));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <p>
        {labels.checkpoint} {target.checkpointId} · {labels.requirement}: {standard.payload.evidenceRequirements[target.requirementOrdinal]?.description}
      </p>
      <label>
        {labels.automaticQuestion}
        <input
          name="automaticPublicQuestion"
          value={question}
          onChange={(event) => {
            setQuestion(event.target.value);
            setApproved(false);
          }}
          maxLength={240}
          required
        />
      </label>
      <label className={styles.confirmation}>
        <input name="automaticPublicApproval" type="checkbox" checked={approved} onChange={(event) => setApproved(event.target.checked)} />
        {labels.approval}
      </label>
      <button type="submit" disabled={pending || !approved || question.length < 8}>
        {labels.automaticSubmit}
      </button>
      {error !== '' ? <p role="alert">{error}</p> : null}
    </form>
  );
}

export function ExternalEvidenceRequestPanel({ standard, locale }: { readonly standard: JudgmentStandardViewResponse; readonly locale: Locale }) {
  const labels = copy[locale];
  const [ordinal, setOrdinal] = useState(0);
  const [requestText, setRequestText] = useState('');
  const [publicQuestion, setPublicQuestion] = useState('');
  const [approved, setApproved] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<{ revisionId: string; value: JudgmentEvidenceProgress } | null>(null);
  const [prepared, setPrepared] = useState<{ fingerprint: string; result: ExternalEvidenceRequestResponse } | null>(null);
  const [checkpointPlan, setCheckpointPlan] = useState<{
    revisionId: string;
    result: ExternalEvidenceRequestResponse | null;
    prepared: boolean;
  } | null>(null);
  const [currentPlan, setCurrentPlan] = useState<{ revisionId: string; ordinal: number; result: ExternalEvidenceRequestResponse | null } | undefined>();
  const [lookingUp, setLookingUp] = useState(false);
  const [searchPending, setSearchPending] = useState(false);
  const [searchOperation, setSearchOperation] = useState<{ planId: string; value: ExternalEvidenceSearchOperationResponse } | null>(null);
  const [searchResults, setSearchResults] = useState<{ operationId: string; value: ExternalEvidenceSearchResultsResponse } | null>(null);
  const command = useRef<{ id: string; fingerprint: string } | null>(null);
  const lookupVersion = useRef(0);
  const checkpointLookupVersion = useRef(0);
  const fingerprint = JSON.stringify([standard.revisionId, ordinal, requestText, publicQuestion]);

  useEffect(() => {
    const controller = new AbortController();
    void judgmentClient.externalEvidenceProgress(standard.cognitionId, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted && value !== null) setProgress({ revisionId: standard.revisionId, value });
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(commandErrorText(failure, locale));
      },
    );
    return () => controller.abort();
  }, [standard.cognitionId, standard.revisionId, locale]);

  async function viewSaved() {
    if (lookingUp) return;
    const version = ++lookupVersion.current;
    setLookingUp(true);
    setError('');
    try {
      const result = await judgmentClient.currentExternalEvidencePlan(standard.cognitionId, ordinal);
      if (version === lookupVersion.current) setCurrentPlan({ revisionId: standard.revisionId, ordinal, result });
      if (result !== null) await loadSavedExecution(result.plan.planId, () => version === lookupVersion.current);
    } catch (failure) {
      if (version === lookupVersion.current) setError(commandErrorText(failure, locale));
    } finally {
      if (version === lookupVersion.current) setLookingUp(false);
    }
  }

  async function viewCheckpoint(checkpointId: string) {
    const version = ++checkpointLookupVersion.current;
    setError('');
    try {
      const result = await judgmentClient.checkpointExternalEvidencePlan(standard.cognitionId, checkpointId);
      if (version === checkpointLookupVersion.current) setCheckpointPlan({ revisionId: standard.revisionId, result, prepared: false });
      if (result !== null) await loadSavedExecution(result.plan.planId, () => version === checkpointLookupVersion.current);
    } catch (failure) {
      if (version === checkpointLookupVersion.current) setError(commandErrorText(failure, locale));
    }
  }

  async function loadSavedExecution(planId: string, isCurrent: () => boolean) {
    const operation = await judgmentClient.externalEvidenceSearchOperationForPlan(planId);
    if (operation === null || !isCurrent()) return;
    setSearchOperation({ planId, value: operation });
    const results = await judgmentClient.externalEvidenceSearchResults(operation.operationId);
    if (isCurrent()) setSearchResults({ operationId: operation.operationId, value: results });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!approved || pending) return;
    setPending(true);
    setError('');
    if (command.current?.fingerprint !== fingerprint) command.current = { id: crypto.randomUUID(), fingerprint };
    try {
      const preconditions = await judgmentClient.externalSearchPreconditions();
      const result = await judgmentClient.createExternalEvidenceRequest({
        commandId: command.current.id,
        cognitionId: standard.cognitionId,
        expectedRevisionId: standard.revisionId,
        requirementOrdinal: ordinal,
        requestText,
        publicQuestion,
        publicQuestionPubliclyApproved: true,
        expectedP5Revision: preconditions.p5Revision,
        expectedDataPermissionGeneration: preconditions.dataPermissionGeneration,
        expectedDeletionGeneration: preconditions.deletionGeneration,
        expectedRestoreEpoch: preconditions.restoreEpoch,
      });
      lookupVersion.current += 1;
      setPrepared({ fingerprint, result });
      setProgress({ revisionId: standard.revisionId, value: result.progress });
      setCurrentPlan({ revisionId: standard.revisionId, ordinal, result });
    } catch (failure) {
      setError(commandErrorText(failure, locale, { recovery: 'IDEMPOTENT_RECEIPT' }));
    } finally {
      setPending(false);
    }
  }

  async function startSearch(result: ExternalEvidenceRequestResponse) {
    if (searchPending || result.admission.status !== 'ADMITTED') return;
    setSearchPending(true);
    setError('');
    try {
      const operation = await judgmentClient.startExternalEvidenceSearch({
        gapId: result.gap.gapId,
        gapGeneration: result.gap.generation,
        planId: result.plan.planId,
        planDigest: result.plan.canonicalDigest,
      });
      setSearchOperation({ planId: result.plan.planId, value: operation });
      setSearchResults({ operationId: operation.operationId, value: [] });
    } catch (failure) {
      setError(commandErrorText(failure, locale, { recovery: 'IDEMPOTENT_RECEIPT' }));
    } finally {
      setSearchPending(false);
    }
  }

  async function refreshSearch(result: ExternalEvidenceRequestResponse, operationId: string) {
    if (searchPending) return;
    const checkpoint = result.plan.checkpointOrdinal !== null;
    const version = checkpoint ? ++checkpointLookupVersion.current : ++lookupVersion.current;
    setSearchPending(true);
    setError('');
    try {
      const [operation, results, current] = await Promise.all([
        judgmentClient.externalEvidenceSearchOperation(operationId),
        judgmentClient.externalEvidenceSearchResults(operationId),
        checkpoint
          ? judgmentClient.checkpointExternalEvidencePlan(standard.cognitionId, result.plan.checkpointId)
          : judgmentClient.currentExternalEvidencePlan(standard.cognitionId, ordinal),
      ]);
      if (version !== (checkpoint ? checkpointLookupVersion.current : lookupVersion.current)) return;
      if (checkpoint) setCheckpointPlan({ revisionId: standard.revisionId, result: current, prepared: false });
      else {
        setCurrentPlan({ revisionId: standard.revisionId, ordinal, result: current });
        setPrepared((previous) => {
          if (previous?.result.gap.gapId !== result.gap.gapId) return previous;
          return current?.gap.gapId === result.gap.gapId ? { ...previous, result: current } : null;
        });
      }
      if (current !== null) setProgress({ revisionId: standard.revisionId, value: current.progress });
      setSearchOperation(current === null ? null : { planId: current.plan.planId, value: operation });
      setSearchResults(current === null ? null : { operationId, value: results });
    } catch (failure) {
      if (version === (checkpoint ? checkpointLookupVersion.current : lookupVersion.current)) setError(commandErrorText(failure, locale));
    } finally {
      setSearchPending(false);
    }
  }

  function planDetails(result: ExternalEvidenceRequestResponse, preparedPlan: boolean) {
    const operation = searchOperation?.planId === result.plan.planId ? searchOperation.value : null;
    return (
      <PlanDetails
        result={result}
        locale={locale}
        prepared={preparedPlan}
        operation={operation}
        results={operation === null || searchResults?.operationId !== operation.operationId ? [] : searchResults.value}
        pending={searchPending}
        onStart={() => void startSearch(result)}
        onRefresh={() => operation === null || void refreshSearch(result, operation.operationId)}
      />
    );
  }

  const visiblePlan = prepared?.fingerprint === fingerprint ? prepared.result : null;
  return (
    <section className={styles.panel} aria-label={labels.title}>
      <h3>{labels.title}</h3>
      <p>{labels.intro}</p>
      {progress?.revisionId === standard.revisionId ? <ProgressDetails progress={progress.value} locale={locale} /> : null}
      {progress?.revisionId === standard.revisionId
        ? progress.value.checkpoints.map((checkpoint) => {
            const target = checkpoint.publicQuery;
            if (target?.state === 'AWAITING_CONFIRMATION')
              return (
                <AutomaticQueryConfirmation
                  key={target.checkpointId}
                  standard={standard}
                  target={target}
                  locale={locale}
                  onPrepared={(result) => {
                    setProgress({ revisionId: standard.revisionId, value: result.progress });
                    setCheckpointPlan({ revisionId: standard.revisionId, result, prepared: true });
                  }}
                />
              );
            if (target?.state === 'PREPARED')
              return (
                <button key={target.checkpointId} type="button" onClick={() => void viewCheckpoint(target.checkpointId)}>
                  {labels.viewCheckpoint} {checkpoint.ordinal}
                </button>
              );
            return null;
          })
        : null}
      <form onSubmit={(event) => void submit(event)}>
        <label>
          {labels.requirement}
          <select
            value={ordinal}
            onChange={(event) => {
              lookupVersion.current += 1;
              setOrdinal(Number(event.target.value));
              setCurrentPlan(undefined);
              setLookingUp(false);
            }}
          >
            {standard.payload.evidenceRequirements.map((requirement, index) => (
              <option key={`${index}:${requirement.role}`} value={index}>
                {requirement.description}
              </option>
            ))}
          </select>
        </label>
        <label>
          {labels.request}
          <textarea value={requestText} onChange={(event) => setRequestText(event.target.value)} placeholder={labels.requestHint} maxLength={4_000} required />
        </label>
        <label>
          {labels.question}
          <input
            value={publicQuestion}
            onChange={(event) => {
              setPublicQuestion(event.target.value);
              setApproved(false);
            }}
            maxLength={240}
            required
          />
        </label>
        <label className={styles.confirmation}>
          <input type="checkbox" checked={approved} onChange={(event) => setApproved(event.target.checked)} />
          {labels.approval}
        </label>
        <button type="submit" disabled={pending || !approved || requestText.length === 0 || publicQuestion.length < 8}>
          {labels.submit}
        </button>
      </form>
      <button type="button" disabled={lookingUp} onClick={() => void viewSaved()}>
        {labels.viewSaved}
      </button>
      {error !== '' ? <p role="alert">{error}</p> : null}
      {visiblePlan !== null ? planDetails(visiblePlan, true) : null}
      {checkpointPlan?.revisionId === standard.revisionId && checkpointPlan.result !== null
        ? planDetails(checkpointPlan.result, checkpointPlan.prepared)
        : null}
      {checkpointPlan?.revisionId === standard.revisionId && checkpointPlan.result === null ? <p>{labels.noSaved}</p> : null}
      {visiblePlan === null && currentPlan?.revisionId === standard.revisionId && currentPlan.ordinal === ordinal && currentPlan.result !== null
        ? planDetails(currentPlan.result, false)
        : null}
      {currentPlan?.revisionId === standard.revisionId && currentPlan.ordinal === ordinal && currentPlan.result === null ? <p>{labels.noSaved}</p> : null}
    </section>
  );
}
