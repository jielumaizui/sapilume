import type { CapabilityLearningView } from '@sapilume/core/control-center/capability-contract';
import { useEffect, useMemo, useState } from 'react';
import { capabilityClient } from '../api/capability-client';
import { commandErrorText } from '../api/command-error';
import primitives from '../components/primitives.module.css';
import { CapabilityResultView } from '../features/cognition-workshop/CapabilityResultView';
import type { Locale } from '../i18n';
import styles from './improvements.module.css';
import { ProductChangePanel } from './ProductChangePanel';

const states = {
  BUILDING: ['正在生成方法', 'Building a method'],
  TRAINING: ['正在训练预览', 'Training preview'],
  PREVIEW_READY: ['训练预览已完成', 'Training preview ready'],
  REJECTED: ['本次未生成新方法', 'No new method produced'],
  FAILED: ['本次学习未完成', 'Learning failed'],
  INVALIDATED: ['学习输入已失效', 'Learning input invalidated'],
  CANCELLED: ['学习已停止', 'Learning stopped'],
  INTERRUPTED_UNKNOWN: ['发送后的结果未知，请停止本次尝试后重新发起', 'Sent result unknown. Stop this attempt before starting another.'],
} as const;
const comparisonStates = {
  NOT_STARTED: ['比较尚未开始', 'Comparison has not started'],
  TRAINING: ['正在比较训练任务', 'Comparing training tasks'],
  COMPARING: ['正在独立比较新缺口', 'Comparing independent new gaps'],
  QUALIFIED: ['学习流程已通过独立比较', 'Learning workflow passed independent comparison'],
  REJECTED: ['学习流程未通过比较', 'Learning workflow did not pass'],
  INCONCLUSIVE: ['比较收益尚无充分证据', 'Insufficient evidence of improvement'],
  EVIDENCE_UNAVAILABLE: ['当前预算或窗口不足，证据不可用', 'Evidence unavailable within the current budget or window'],
  INVALIDATED: ['比较输入已失效', 'Comparison input invalidated'],
  CANCELLED: ['比较已停止', 'Comparison stopped'],
} as const;

export function CapabilityLearningDetail({ id, locale }: { readonly id: string; readonly locale: Locale }) {
  const [loaded, setLoaded] = useState<{ id: string; detail: CapabilityLearningView } | null>(null);
  const detail = loaded?.id === id ? loaded.detail : null;
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const query = useMemo(() => ({ id, revision: refresh }), [id, refresh]);
  const active = detail !== null && ['BUILDING', 'TRAINING'].includes(detail.state);
  const learner = detail?.outputRole === 'LEARNING_METHOD',
    comparison = detail?.learningMethod;
  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const next = await capabilityClient.learning(query.id, controller.signal);
        if (!controller.signal.aborted) {
          setLoaded({ id: query.id, detail: next });
          setError(null);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure);
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = active
      ? setInterval(() => {
          if (document.visibilityState === 'visible') void read();
        }, 1000)
      : null;
    return () => {
      controller.abort();
      if (timer !== null) clearInterval(timer);
    };
  }, [query, active]);
  const stop = async () => {
    if (detail === null || busy) return;
    setBusy(true);
    try {
      setLoaded({ id, detail: await capabilityClient.cancelLearning(id, detail.revision) });
      setError(null);
    } catch (failure) {
      setError(failure);
      setRefresh((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };
  const activate = async () => {
    const subject = comparison?.activation;
    if (busy || subject == null || subject.active) return;
    setBusy(true);
    try {
      await capabilityClient.activateLearningMethod(subject.candidateId, {
        commandId: crypto.randomUUID(),
        evaluationId: subject.evaluationId,
        expectedSlotRevision: subject.slotRevision,
      });
      setError(null);
      setRefresh((value) => value + 1);
    } catch (failure) {
      setError(failure);
      setRefresh((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };
  const title = learner
    ? locale === 'zh'
      ? '学习流程比较'
      : 'Learning workflow comparison'
    : locale === 'zh'
      ? '能力学习预览'
      : 'Capability learning preview';
  const status =
    detail === null
      ? locale === 'zh'
        ? '正在读取'
        : 'Loading'
      : learner && comparison != null
        ? detail.state === 'BUILDING'
          ? locale === 'zh'
            ? '正在构建学习流程'
            : 'Building a learning workflow'
          : comparisonStates[comparison.state][locale === 'zh' ? 0 : 1]
        : states[detail.state][locale === 'zh' ? 0 : 1];
  return (
    <section className={primitives.surfaceCard} aria-label={title} aria-busy={busy}>
      <h2>{title}</h2>
      <p>
        {learner
          ? locale === 'zh'
            ? '在六个独立新缺口上比较两种流程，每种流程尝试两次。通过完整比较并启用后，才用于后续方法构建。'
            : [
                'Compare two workflows on six independent new gaps, with two attempts per workflow.',
                'Full comparison and activation are required before future method builds.',
              ].join(' ')
          : locale === 'zh'
            ? '这是选定资料上的训练预览，尚未通过独立验证。通过独立验证并启用后，才能用于普通任务。'
            : [
                'This preview uses selected training evidence and has not passed independent validation.',
                'Independent validation and activation are required before ordinary task use.',
              ].join(' ')}
      </p>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      <p role="status">{status}</p>
      {detail?.explanation == null ? null : <p>{detail.explanation}</p>}
      {detail?.state === 'PREVIEW_READY' && detail.preview === null && !learner ? (
        <p>
          {locale === 'zh'
            ? '预览已不可读取：输入已失效或保留期已结束。'
            : 'The preview is unavailable because its inputs are invalid or its retention period has ended.'}
        </p>
      ) : null}
      {comparison == null ? null : (
        <section aria-label={locale === 'zh' ? '独立比较进度' : 'Independent comparison progress'}>
          {comparison.title === null ? null : <h3>{comparison.title}</h3>}
          <p role="status">{comparisonStates[comparison.state][locale === 'zh' ? 0 : 1]}</p>
          <p>
            {locale === 'zh'
              ? `训练尝试：${comparison.completedTrainingAttempts} / 6；独立比较：${comparison.completedAttempts} / ${comparison.requiredAttempts}`
              : [
                  `Training attempts: ${comparison.completedTrainingAttempts} / 6;`,
                  `independent comparison: ${comparison.completedAttempts} / ${comparison.requiredAttempts}`,
                ].join(' ')}
          </p>
          {comparison.minimumDays === null ? null : (
            <p>
              {locale === 'zh'
                ? `创建时的预算估计：${comparison.minimumDays} 天；执行会按当前预算和剩余工作重新检查。`
                : `Initial budget estimate: ${comparison.minimumDays} days. Execution checks the current budget and remaining work.`}
            </p>
          )}
          {comparison.budgetWait ? <p>{locale === 'zh' ? '等待预算或评估容量可用后继续' : 'Waiting for budget or evaluation capacity to continue'}</p> : null}
          <p>
            {locale === 'zh'
              ? `模型调用：${comparison.modelCalls}；token：${comparison.tokens ?? '未知'}`
              : `Model calls: ${comparison.modelCalls}; tokens: ${comparison.tokens ?? 'unknown'}`}
          </p>
          {comparison.activation?.active ? (
            <p>{locale === 'zh' ? '已用于后续方法构建' : 'Active for future method builds'}</p>
          ) : comparison.activation == null ? null : (
            <button type="button" disabled={busy} onClick={() => void activate()}>
              {locale === 'zh' ? '启用学习流程' : 'Activate learning workflow'}
            </button>
          )}
        </section>
      )}
      <div className={styles.actions}>
        <button type="button" disabled={busy} onClick={() => setRefresh((value) => value + 1)}>
          {locale === 'zh' ? '刷新学习状态' : 'Refresh learning status'}
        </button>
        {detail !== null && ['BUILDING', 'TRAINING', 'INTERRUPTED_UNKNOWN'].includes(detail.state) ? (
          <button type="button" disabled={busy} onClick={() => void stop()}>
            {locale === 'zh' ? '停止学习' : 'Stop learning'}
          </button>
        ) : null}
      </div>
      {detail?.preview == null ? null : (
        <section key={detail.preview.capabilityRevisionId}>
          <h3>{detail.preview.title}</h3>
          <p>{detail.preview.changeExplanation}</p>
          <CapabilityResultView view={detail.preview.view} output={detail.preview.output} evidenceRefs={detail.preview.evidenceRefs} locale={locale} />
        </section>
      )}
      {detail?.productChange == null ? null : (
        <ProductChangePanel key={detail.learningAttemptId} detail={detail} locale={locale} onUpdated={(next) => setLoaded({ id, detail: next })} />
      )}
    </section>
  );
}
