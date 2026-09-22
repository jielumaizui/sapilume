import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { JudgmentStandardViewResponse, ExternalEvidenceRequestResponse, JudgmentEvidenceProgress } from '@sapilume/core/control-center/judgment-contract';
import { judgmentClient } from '../../api/judgment-client';
import { commandErrorText } from '../../api/command-error';
import type { Locale } from '../../i18n';
import styles from './external-evidence-request.module.css';

const copy = {
  zh: {
    title: '准备公开证据查询',
    intro: '这里只保存本地缺口与查询计划，不会联网。公开问题将来可能发给 Tavily；请勿包含姓名、私有路径、会话内容或内部代号。',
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
    coverage: '条件覆盖：已覆盖 / 部分 / 未知',
    causeUser: '原因：用户明确请求',
    causeAutomatic: '原因：自动检查点',
    automaticQuestion: '检查点的公开问题（请自行填写，不要粘贴私人内容）',
    automaticSubmit: '确认检查点查询',
    viewCheckpoint: '查看此检查点的查询',
    budget: '最坏预算：2 次 Basic 查询 / 2 credits，最多 5 次抓取',
    bytesUnknown: '抓取字节上限待授权',
    unknown: '提供方余额、产品剩余额度、费用及可信重置时间未知；当前不具备外发资格。',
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
      SEARCH_GRANT_DENIED: '查询用途未授权',
      FETCH_GRANT_DENIED: '公开网页抓取用途未授权',
      GAP_NOT_OPEN: '缺口或计划已失效',
      CAUSAL_DEPTH_LIMIT: '超过自动搜索因果深度',
      PROVIDER_ALLOWANCE_UNVERIFIED: '提供方余额未核实',
      PRODUCT_BUDGET_UNAVAILABLE: '产品预算尚未启用',
    },
  },
  en: {
    title: 'Prepare a public evidence query',
    intro:
      'This saves a local gap and query plan only; it does not connect to the web. ' +
      'The public question may later go to Tavily. Exclude names, private paths, session content and internal codes.',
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
    coverage: 'Requirement coverage: covered / partial / unknown',
    causeUser: 'Cause: explicit user request',
    causeAutomatic: 'Cause: automatic checkpoint',
    automaticQuestion: 'Public question for this checkpoint (write it yourself; exclude private content)',
    automaticSubmit: 'Confirm checkpoint query',
    viewCheckpoint: 'View this checkpoint query',
    budget: 'Worst case: 2 Basic requests / 2 credits, up to 5 fetches',
    bytesUnknown: 'fetch byte limit awaits authorization',
    unknown: 'Provider and product balances, cost and trusted reset are unknown; sending is not admitted.',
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
      SEARCH_GRANT_DENIED: 'Search use is not authorized',
      FETCH_GRANT_DENIED: 'Public fetch use is not authorized',
      GAP_NOT_OPEN: 'The gap or plan is stale',
      CAUSAL_DEPTH_LIMIT: 'Automatic search depth exceeded',
      PROVIDER_ALLOWANCE_UNVERIFIED: 'Provider allowance is unverified',
      PRODUCT_BUDGET_UNAVAILABLE: 'Product budget is not active',
    },
  },
} as const;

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
          {labels.checkpoint} {checkpoint.ordinal}: {checkpoint.publicQuery?.state === 'PREPARED' ? labels.prepared : checkpoint.result}
          {checkpoint.summary === null ? null : (
            <>
              {' · '}
              {labels.summary}: {checkpoint.summary.positiveCount} / {checkpoint.summary.negativeCount} / {checkpoint.summary.unknownCount}
              {' · '}
              {labels.coverage}: {checkpoint.summary.coverageBitmap.join(' / ')}
            </>
          )}
        </p>
      ))}
    </div>
  );
}

function PlanDetails({ result, locale, prepared }: { readonly result: ExternalEvidenceRequestResponse; readonly locale: Locale; readonly prepared: boolean }) {
  const labels = copy[locale];
  return (
    <div role={prepared ? 'status' : undefined}>
      <p>{prepared ? labels.prepared : labels.existing}</p>
      <p>{result.plan.checkpointOrdinal === null ? labels.causeUser : `${labels.causeAutomatic} ${result.plan.checkpointOrdinal}`}</p>
      <p>{result.plan.rounds[0]?.publicQuestion}</p>
      <p>POST https://api.tavily.com/search</p>
      <p>
        {labels.budget};{' '}
        {result.admission.quote.maxFetchBytes === null
          ? labels.bytesUnknown
          : `${result.admission.quote.maxFetchBytes.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')} bytes`}
        .
      </p>
      <p>{labels.unknown}</p>
      <p>
        {labels.denials}: {result.admission.denialReasons.map((reason) => labels.reasons[reason]).join(locale === 'zh' ? '、' : '; ')}
      </p>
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
    } catch (failure) {
      if (version === checkpointLookupVersion.current) setError(commandErrorText(failure, locale));
    }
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
      {visiblePlan !== null ? <PlanDetails result={visiblePlan} locale={locale} prepared /> : null}
      {checkpointPlan?.revisionId === standard.revisionId && checkpointPlan.result !== null ? (
        <PlanDetails result={checkpointPlan.result} locale={locale} prepared={checkpointPlan.prepared} />
      ) : null}
      {checkpointPlan?.revisionId === standard.revisionId && checkpointPlan.result === null ? <p>{labels.noSaved}</p> : null}
      {visiblePlan === null && currentPlan?.revisionId === standard.revisionId && currentPlan.ordinal === ordinal && currentPlan.result !== null ? (
        <PlanDetails result={currentPlan.result} locale={locale} prepared={false} />
      ) : null}
      {currentPlan?.revisionId === standard.revisionId && currentPlan.ordinal === ordinal && currentPlan.result === null ? <p>{labels.noSaved}</p> : null}
    </section>
  );
}
