import type { LearningMethodOpportunity } from '@sapilume/core/control-center/capability-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { capabilityClient } from '../api/capability-client';
import { commandErrorText } from '../api/command-error';
import primitives from '../components/primitives.module.css';
import { useCommandRecovery } from '../hooks/useCommandRecovery';
import type { Locale } from '../i18n';
import styles from './improvements.module.css';

export function LearningMethodPanel({ locale, epoch }: { readonly locale: Locale; readonly epoch: number }) {
  const navigate = useNavigate(),
    [loaded, setLoaded] = useState<{ epoch: number; refresh: number; value: LearningMethodOpportunity } | null>(null),
    [goal, setGoal] = useState(''),
    [days, setDays] = useState(30),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown | null>(null),
    [refresh, setRefresh] = useState(0);
  const recovery = useCommandRecovery();
  const savedGoal = useRef<{ question: string; requestId: string; problem?: Awaited<ReturnType<typeof capabilityClient.create>> } | null>(null);
  const query = useMemo(() => ({ epoch, refresh }), [epoch, refresh]);
  const opportunity = loaded?.epoch === epoch && loaded.refresh === refresh ? loaded.value : null;
  useEffect(() => {
    const controller = new AbortController();
    void capabilityClient
      .learningMethodOpportunity(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setLoaded({ ...query, value });
          setError(null);
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure);
      });
    return () => controller.abort();
  }, [query]);
  const start = async () => {
    if (busy || !opportunity?.ready || goal.trim().length === 0) return;
    setBusy(true);
    const question = goal.trim();
    if (savedGoal.current?.question !== question) savedGoal.current = { question, requestId: crypto.randomUUID() };
    const goalCommand = savedGoal.current;
    const requestId = crypto.randomUUID();
    try {
      await recovery.run(async () => {
        goalCommand.problem ??= await capabilityClient.create({ requestId: goalCommand.requestId, question, sourceRefs: [] });
        const problem = goalCommand.problem;
        const result = await capabilityClient.learn({
          requestId,
          evaluationWindowDays: days,
          target: {
            kind: 'LEARNING_METHOD',
            problemId: problem.problemId,
            goalEvidenceRefs: [
              { sourceId: problem.goalSourceId!, sourceRevisionId: problem.goalSourceRevisionId!, evidenceSpanId: problem.goalEvidenceSpanId! },
            ],
          },
        });
        await navigate(`/improvements?learning=${encodeURIComponent(result.learningAttemptId)}`);
        setRefresh((value) => value + 1);
      });
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  const rollback = async () => {
    if (busy || opportunity?.currentMethod.kind !== 'LEARNED') return;
    setBusy(true);
    try {
      const input = { commandId: crypto.randomUUID(), expectedSlotRevision: opportunity.slotRevision };
      await recovery.run(async () => {
        await capabilityClient.rollbackLearningMethod(input);
      });
      setRefresh((value) => value + 1);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={primitives.surfaceCard} aria-label={locale === 'zh' ? '学习流程改进' : 'Learning workflow improvement'} aria-busy={busy}>
      <h2>{locale === 'zh' ? '学习流程改进' : 'Learning workflow improvement'}</h2>
      <p>
        {locale === 'zh'
          ? '完成至少三次独立学习后，可以改进后续方法的构建流程。新流程需要独立比较并启用。'
          : [
              'After at least three independent learning attempts, improve the workflow that builds future methods.',
              'A new workflow requires independent comparison and activation.',
            ].join(' ')}
      </p>
      {opportunity === null ? null : (
        <>
          <p>
            {locale === 'zh'
              ? `已结算独立尝试：${opportunity.settledAttempts} / ${opportunity.requiredAttempts}`
              : `Settled independent attempts: ${opportunity.settledAttempts} / ${opportunity.requiredAttempts}`}
          </p>
          <p>
            {opportunity.currentMethod.kind === 'BUILTIN_LEARNER'
              ? locale === 'zh'
                ? '当前使用内置学习流程'
                : 'Using the built-in learning workflow'
              : locale === 'zh'
                ? `当前流程：${opportunity.title}`
                : `Current workflow: ${opportunity.title}`}
          </p>
          {!opportunity.canLearn ? <p>{locale === 'zh' ? '学习已暂停' : 'Learning is paused'}</p> : null}
          {!opportunity.modelConfigured ? <p>{locale === 'zh' ? '请先配置并验证构建模型' : 'Configure and verify a build model first'}</p> : null}
          {opportunity.busy ? <p>{locale === 'zh' ? '正在处理已接受的学习任务' : 'An accepted learning attempt is in progress'}</p> : null}
        </>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      <fieldset className={styles.commandFields} disabled={busy || recovery.pending}>
        <label className={styles.field}>
          {locale === 'zh' ? '希望学习流程如何改进' : 'How should the learning workflow improve?'}
          <textarea rows={4} value={goal} maxLength={4000} disabled={busy} onChange={(event) => setGoal(event.target.value)} />
        </label>
        <label className={styles.field}>
          {locale === 'zh' ? '比较有效窗口（天）' : 'Comparison validity window (days)'}
          <input type="number" min={1} max={3650} value={days} disabled={busy} onChange={(event) => setDays(Number(event.target.value))} />
        </label>
        <p>
          {locale === 'zh'
            ? '比较按当前每日预算逐步进行。预算或窗口不足时会保留“证据不可用”状态。'
            : 'Comparison proceeds within the current daily budget. Insufficient budget or time remains evidence unavailable.'}
        </p>
        <div className={styles.actions}>
          <button
            type="button"
            disabled={busy || !opportunity?.ready || goal.trim().length === 0 || !Number.isInteger(days) || days < 1 || days > 3650}
            onClick={() => void start()}
          >
            {locale === 'zh' ? '改进学习流程' : 'Improve learning workflow'}
          </button>
          {opportunity?.currentMethod.kind === 'LEARNED' ? (
            <button type="button" disabled={busy} onClick={() => void rollback()}>
              {locale === 'zh' ? '回退学习流程' : 'Roll back learning workflow'}
            </button>
          ) : null}
          <button type="button" disabled={busy} onClick={() => setRefresh((value) => value + 1)}>
            {locale === 'zh' ? '刷新' : 'Refresh'}
          </button>
        </div>
      </fieldset>
      {recovery.pending ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void recovery
              .run()
              .then(() => {
                setError(null);
                setRefresh((value) => value + 1);
              }, setError)
              .finally(() => setBusy(false));
          }}
        >
          {locale === 'zh' ? '恢复上次提交结果' : 'Recover previous submission'}
        </button>
      ) : null}
    </section>
  );
}
