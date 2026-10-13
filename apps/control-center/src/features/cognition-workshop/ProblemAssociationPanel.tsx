import type { CorrectProblemAssociation, ProblemDetail } from '@sapilume/core/control-center/capability-contract';
import { useEffect, useRef, useState } from 'react';
import { capabilityClient } from '../../api/capability-client';
import { commandErrorText } from '../../api/command-error';
import { problemAssociationClient } from '../../api/problem-association-client';
import { ApiCommandOutcomeUnknown, ApiRequestTimeout } from '../../api/transport';
import { useCommandRecovery } from '../../hooks/useCommandRecovery';
import type { Locale } from '../../i18n';
import styles from './problem-analysis.module.css';

type EpisodePage = Awaited<ReturnType<typeof problemAssociationClient.list>>;
export function ProblemAssociationPanel({
  problem,
  locale,
  onChanged,
  onLockChange,
  disabled = false,
}: {
  readonly disabled?: boolean;
  readonly problem: ProblemDetail;
  readonly locale: Locale;
  readonly onChanged: () => Promise<void>;
  readonly onLockChange: (locked: boolean) => void;
}) {
  const [open, setOpen] = useState(false),
    [page, setPage] = useState<EpisodePage | null>(null);
  const [after, setAfter] = useState<EpisodePage['nextCursor']>(null),
    [refresh, setRefresh] = useState(0);
  const [targets, setTargets] = useState<Awaited<ReturnType<typeof capabilityClient.problems>> | null>(null);
  const [targetCursor, setTargetCursor] = useState<string | undefined>();
  const [episodeId, setEpisodeId] = useState(''),
    [targetId, setTargetId] = useState(''),
    [explanation, setExplanation] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [saved, setSaved] = useState(false);
  const pending = useRef<CorrectProblemAssociation | null>(null);
  const recovery = useCommandRecovery();
  useEffect(() => {
    onLockChange(busy || recovery.pending);
    return () => onLockChange(false);
  }, [busy, recovery.pending, onLockChange]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Owner changes invalidate this page even with an unchanged cursor.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void Promise.all([
      problemAssociationClient.list(problem.problemId, after, controller.signal),
      capabilityClient.problems(targetCursor, controller.signal),
    ]).then(
      ([episodes, choices]) => {
        if (!controller.signal.aborted) {
          setPage(episodes);
          setTargets(choices);
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [open, problem.problemId, problem.revision, after, targetCursor, refresh]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      if (pending.current === null) {
        const episode = page?.items.find((item) => item.episodeId === episodeId);
        if (episode === undefined || targetId.length === 0) return;
        const target = await capabilityClient.problem(targetId);
        pending.current = {
          requestId: crypto.randomUUID(),
          episodeId,
          fromProblemId: problem.problemId,
          toProblemId: targetId,
          expectedEpisodeRevision: episode.revision,
          expectedFromProblemRevision: problem.revision,
          expectedToProblemRevision: target.revision,
          explanation,
        };
      }
      const command = pending.current;
      await recovery.run(async () => {
        await problemAssociationClient.correct(command);
      });
      pending.current = null;
      setExplanation('');
      setEpisodeId('');
      setSaved(true);
      setRefresh((value) => value + 1);
      await onChanged();
    } catch (failure) {
      if (!(failure instanceof ApiCommandOutcomeUnknown) && !(failure instanceof ApiRequestTimeout && failure.outcomeMayBeCommitted)) pending.current = null;
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{locale === 'zh' ? '纠正经历的问题归属' : 'Correct an episode’s question'}</summary>
      {open ? (
        <>
          <p className={styles.note}>
            {locale === 'zh'
              ? '将已结束的经历关联到正确问题。原执行、来源和独立经历身份保留；原问题的成功反馈不会移作新问题的成功。'
              : 'Correct the question for a completed episode. Original execution and evidence remain; previous success does not apply to the new goal.'}
          </p>
          <fieldset className={styles.commandFields} disabled={disabled || busy || recovery.pending}>
            <label>
              {locale === 'zh' ? '要纠正的经历' : 'Episode to correct'}
              <select value={episodeId} onChange={(event) => setEpisodeId(event.target.value)}>
                <option value="">{locale === 'zh' ? '选择经历' : 'Select an episode'}</option>
                {page?.items.map((item) => (
                  <option key={item.episodeId} value={item.episodeId}>
                    {new Date(item.createdAtMs).toLocaleString(locale)} · {item.episodeId.slice(0, 8)}
                    {!item.associationValid ? (locale === 'zh' ? '（纠正证据已失效）' : ' (correction evidence unavailable)') : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className={styles.actions}>
              <button
                type="button"
                disabled={after === null}
                onClick={() => {
                  setAfter(null);
                  setEpisodeId('');
                }}
              >
                {locale === 'zh' ? '经历首页' : 'First episodes'}
              </button>
              <button
                type="button"
                disabled={page?.nextCursor == null}
                onClick={() => {
                  setAfter(page!.nextCursor);
                  setEpisodeId('');
                }}
              >
                {locale === 'zh' ? '更多经历' : 'More episodes'}
              </button>
            </div>
            <label>
              {locale === 'zh' ? '正确的问题' : 'Correct question'}
              <select value={targetId} onChange={(event) => setTargetId(event.target.value)}>
                <option value="">{locale === 'zh' ? '选择问题' : 'Select a question'}</option>
                {targets?.items
                  .filter((item) => item.problemId !== problem.problemId && item.status !== 'CLOSED')
                  .map((item) => (
                    <option key={item.problemId} value={item.problemId}>
                      {item.question}
                    </option>
                  ))}
              </select>
            </label>
            <div className={styles.actions}>
              <button
                type="button"
                disabled={targetCursor === undefined}
                onClick={() => {
                  setTargetCursor(undefined);
                  setTargetId('');
                }}
              >
                {locale === 'zh' ? '问题首页' : 'First questions'}
              </button>
              <button
                type="button"
                disabled={targets?.nextCursor == null}
                onClick={() => {
                  setTargetCursor(targets!.nextCursor!);
                  setTargetId('');
                }}
              >
                {locale === 'zh' ? '更多问题' : 'More questions'}
              </button>
            </div>
            <label>
              {locale === 'zh' ? '纠正说明（保存为你的原文证据）' : 'Correction explanation (saved as your exact evidence)'}
              <textarea maxLength={4000} value={explanation} onChange={(event) => setExplanation(event.target.value)} />
            </label>
            <button type="button" disabled={!episodeId || !targetId || !explanation.trim()} onClick={() => void submit()}>
              {locale === 'zh' ? '确认纠正归属' : 'Confirm association correction'}
            </button>
          </fieldset>
          {recovery.pending ? (
            <button type="button" disabled={busy} onClick={() => void submit()}>
              {locale === 'zh' ? '恢复上次纠正结果' : 'Recover previous correction'}
            </button>
          ) : null}
          {saved ? <p role="status">{locale === 'zh' ? '归属已纠正，原执行记录保持不变。' : 'Association corrected; original execution preserved.'}</p> : null}
          {error ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
        </>
      ) : null}
    </details>
  );
}
