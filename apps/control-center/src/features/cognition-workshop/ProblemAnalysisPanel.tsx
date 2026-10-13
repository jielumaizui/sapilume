import { ProblemAssociationPanel } from './ProblemAssociationPanel';
import type { CapabilityStatus, ProblemDetail, ProblemSourceRef, ProblemThread } from '@sapilume/core/control-center/capability-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { capabilityClient } from '../../api/capability-client';
import { commandErrorText } from '../../api/command-error';
import { useCommandRecovery } from '../../hooks/useCommandRecovery';
import type { Locale } from '../../i18n';
import { ProblemResult } from './ProblemResult';
import { ProblemSourcePicker } from './ProblemSourcePicker';
import styles from './problem-analysis.module.css';
import { executionIsActive } from './problem-labels';

export function ProblemAnalysisPanel({ locale, revision }: { readonly locale: Locale; readonly revision: string }) {
  const navigate = useNavigate();
  const recovery = useCommandRecovery();
  const learningRequest = useRef<string | null>(null);
  const [question, setQuestion] = useState('');
  const [problemClass, setProblemClass] = useState<ProblemThread['problemClass']>('GENERAL');
  const [method, setMethod] = useState('AUTO');
  const [library, setLibrary] = useState<Awaited<ReturnType<typeof capabilityClient.library>>['items']>([]);
  const [evaluationWindowDays, setEvaluationWindowDays] = useState(30);
  const [sourceRefs, setSourceRefs] = useState<ProblemSourceRef[]>([]);
  const [items, setItems] = useState<ProblemThread[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [problemId, setProblemId] = useState<string | null>(null);
  const [problem, setProblem] = useState<ProblemDetail | null>(null);
  const [status, setStatus] = useState<CapabilityStatus | null>(null);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [associationPending, setAssociationPending] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [refresh, setRefresh] = useState(0);
  const readGeneration = `${revision}:${refresh}`;
  const latestReadGeneration = useRef(readGeneration);
  latestReadGeneration.current = readGeneration;
  const activeExecution = status !== null && executionIsActive(status.state) ? status.executionId : null;
  const chosenMethod = library.find((item) => item.capability?.capabilityId === method)?.capability;
  const createRequest = useRef<string | null>(null);
  const answerRequest = useRef<string | null>(null);
  const analyzeRequest = useRef<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void capabilityClient.problems(cursor, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted && latestReadGeneration.current === readGeneration) {
          setItems(page.items);
          setNextCursor(page.nextCursor);
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [cursor, readGeneration]);
  useEffect(() => {
    const controller = new AbortController();
    void capabilityClient.library(controller.signal).then(
      (page) => {
        if (!controller.signal.aborted && latestReadGeneration.current === readGeneration) setLibrary(page.items);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [readGeneration]);
  const readProblem = useCallback(async (id: string, signal?: AbortSignal) => {
    const expectedGeneration = latestReadGeneration.current;
    const detail = await capabilityClient.problem(id, signal);
    const next = detail.latestExecution === null ? null : await capabilityClient.status(detail.latestExecution.executionId, signal);
    if (signal?.aborted || latestReadGeneration.current !== expectedGeneration) return;
    setProblem(detail);
    setStatus(next);
  }, []);
  const selectProblem = (id: string) => {
    if (id === problemId) return;
    setAnswer('');
    setMethod('AUTO');
    answerRequest.current = null;
    analyzeRequest.current = null;
    learningRequest.current = null;
    setProblem(null);
    setStatus(null);
    setProblemId(id);
  };
  useEffect(() => {
    const expectedGeneration = readGeneration;
    if (latestReadGeneration.current !== expectedGeneration) return;
    if (problemId === null) {
      setProblem(null);
      setStatus(null);
    }
    if (problemId === null) return;
    const controller = new AbortController();
    void readProblem(problemId, controller.signal).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, [problemId, readProblem, readGeneration]);
  useEffect(() => {
    if (problemId === null || activeExecution === null) return;
    const controller = new AbortController();
    let reading = false;
    const timer = setInterval(() => {
      if (reading || document.visibilityState !== 'visible') return;
      reading = true;
      void readProblem(problemId, controller.signal)
        .catch((failure: unknown) => {
          if (!controller.signal.aborted) setError(failure);
        })
        .finally(() => {
          reading = false;
        });
    }, 1000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [problemId, activeExecution, readProblem]);
  const command = async (operation?: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await recovery.run(operation);
      setRefresh((value) => value + 1);
    } catch (failure) {
      setError(failure);
      if (problemId !== null) {
        try {
          await readProblem(problemId);
        } catch {
          /* Preserve the command error. */
        }
      }
    } finally {
      setBusy(false);
    }
  };
  const create = () =>
    command(async () => {
      createRequest.current ??= crypto.randomUUID();
      const created = await capabilityClient.create({ requestId: createRequest.current, question, sourceRefs, problemClass });
      createRequest.current = null;
      setQuestion('');
      setProblemClass('GENERAL');
      setSourceRefs([]);
      setCursor(undefined);
      selectProblem(created.problemId);
    });
  const analyze = () =>
    command(async () => {
      if (problem === null) return;
      analyzeRequest.current ??= crypto.randomUUID();
      await capabilityClient.analyze({
        requestId: analyzeRequest.current,
        problemId: problem.problemId,
        inputRefs: problem.sourceRefs.map(({ sourceId, sourceRevisionId, evidenceSpanId }) => ({ sourceId, sourceRevisionId, evidenceSpanId })),
        method,
      });
      analyzeRequest.current = null;
      answerRequest.current = null;
      setAnswer('');
      await readProblem(problem.problemId);
    });
  const saveAnswer = () =>
    command(async () => {
      if (problem === null || status === null) return;
      answerRequest.current ??= crypto.randomUUID();
      const input = {
        requestId: answerRequest.current,
        problemId: problem.problemId,
        expectedProblemRevision: problem.revision,
        answer: { kind: 'USER_TEXT' as const, text: answer },
      };
      if (status.state === 'WAITING_OBSERVATION' && status.observationRequestRef !== null) {
        await capabilityClient.continue(status.executionId, { ...input, requestRef: status.observationRequestRef, expectedExecutionRevision: status.revision });
      } else if (status.state === 'SUCCEEDED' && status.episodeId !== null) {
        await capabilityClient.outcome(problem.problemId, {
          requestId: input.requestId,
          expectedProblemRevision: input.expectedProblemRevision,
          answer: input.answer,
          episodeId: status.episodeId,
          executionId: status.executionId,
        });
      }
      answerRequest.current = null;
      setAnswer('');
      await readProblem(problem.problemId);
    });
  return (
    <section className={styles.panel} aria-label={locale === 'zh' ? '问题分析' : 'Problem analysis'} aria-busy={busy}>
      <h2>{locale === 'zh' ? '问题分析' : 'Problem analysis'}</h2>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      <fieldset className={styles.commandFields} disabled={busy || recovery.pending || associationPending}>
        {problem === null ? null : (
          <section aria-label={locale === 'zh' ? '当前问题' : 'Current question'}>
            <h3>{problem.question ?? (locale === 'zh' ? '问题内容已删除' : 'Question content removed')}</h3>
            <div className={styles.actions}>
              <label>
                {locale === 'zh' ? '分析方法' : 'Analysis method'}
                <select
                  value={method}
                  disabled={busy || activeExecution !== null}
                  onChange={(event) => {
                    setMethod(event.target.value);
                    analyzeRequest.current = null;
                  }}
                >
                  <option value="AUTO">{locale === 'zh' ? '自动选择' : 'Automatic selection'}</option>
                  <option value="BASELINE">{locale === 'zh' ? '内置基线方法' : 'Built-in baseline'}</option>
                  {library.flatMap(({ capability }) =>
                    capability?.active
                      ? [
                          <option key={capability.capabilityId} value={capability.capabilityId} disabled={!capability.usable}>
                            {capability.title}
                          </option>,
                        ]
                      : [],
                  )}
                </select>
              </label>
              <button
                type="button"
                disabled={busy || !['OPEN', 'PAUSED'].includes(problem.status) || (status !== null && executionIsActive(status.state))}
                onClick={() => void analyze()}
              >
                {locale === 'zh' ? '分析问题' : 'Analyze'}
              </button>
              <button type="button" disabled={busy} onClick={() => void command(() => readProblem(problem.problemId))}>
                {locale === 'zh' ? '刷新状态' : 'Refresh status'}
              </button>
              <label>
                {locale === 'zh' ? '新方法评价期限' : 'Method evaluation window'}
                <select
                  value={evaluationWindowDays}
                  disabled={busy}
                  onChange={(event) => {
                    setEvaluationWindowDays(Number(event.target.value));
                    learningRequest.current = null;
                  }}
                >
                  {[7, 30, 90].map((days) => (
                    <option key={days} value={days}>
                      {locale === 'zh' ? `${days} 天` : `${days} days`}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={busy || problem.status === 'CLOSED' || problem.question === null}
                onClick={() =>
                  void command(async () => {
                    if (problem.goalSourceId === null || problem.goalSourceRevisionId === null || problem.goalEvidenceSpanId === null) return;
                    learningRequest.current ??= crypto.randomUUID();
                    const attempt = await capabilityClient.learn({
                      requestId: learningRequest.current,
                      evaluationWindowDays,
                      target: {
                        kind: 'USER_REQUEST',
                        problemId: problem.problemId,
                        goalEvidenceRefs: [
                          { sourceId: problem.goalSourceId, sourceRevisionId: problem.goalSourceRevisionId, evidenceSpanId: problem.goalEvidenceSpanId },
                        ],
                      },
                    });
                    learningRequest.current = null;
                    await navigate(`/improvements?learning=${encodeURIComponent(attempt.learningAttemptId)}`);
                  })
                }
              >
                {locale === 'zh' ? '学习新方法 · 训练预览' : 'Learn a method · training preview'}
              </button>
              {status === null || !['ACCEPTED', 'RUNNING', 'WAITING_OBSERVATION', 'INTERRUPTED_UNKNOWN'].includes(status.state) ? null : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void command(async () => {
                      await capabilityClient.cancel(status.executionId, status.revision);
                      await readProblem(problem.problemId);
                    })
                  }
                >
                  {locale === 'zh' ? '停止分析' : 'Stop analysis'}
                </button>
              )}
            </div>
            {chosenMethod == null ? null : (
              <p>
                {locale === 'zh' ? '选择此方法前，请确认输入和适用条件：' : 'Check the inputs and applicability before choosing this method: '}
                {[...chosenMethod.applicability.requiredInputs, ...chosenMethod.applicability.conditions].join(' · ')}
                {chosenMethod.applicability.exclusions.length === 0 ? null : (
                  <span>
                    {' '}
                    · {locale === 'zh' ? '不适用：' : 'Excluded: '}
                    {chosenMethod.applicability.exclusions.join(' · ')}
                  </span>
                )}
              </p>
            )}
            {status === null ? null : <ProblemResult status={status} locale={locale} />}
            {status?.state === 'WAITING_OBSERVATION' && status.observation !== null ? <p>{status.observation.text}</p> : null}
            {(status?.state === 'WAITING_OBSERVATION' && status.observation !== null) || (status?.state === 'SUCCEEDED' && status.output !== null) ? (
              <>
                <label>
                  {status.state === 'WAITING_OBSERVATION'
                    ? locale === 'zh'
                      ? '补充这一次观察'
                      : 'Add this observation'
                    : locale === 'zh'
                      ? '问题解决了吗？也可以指出错误或补充结果。'
                      : 'Was it solved? You can also correct an error or describe the outcome.'}
                  <textarea
                    value={answer}
                    maxLength={4000}
                    disabled={busy}
                    onChange={(event) => {
                      setAnswer(event.target.value);
                      answerRequest.current = null;
                    }}
                  />
                </label>
                <button type="button" disabled={busy || answer.trim().length === 0} onClick={() => void saveAnswer()}>
                  {status.state === 'WAITING_OBSERVATION'
                    ? locale === 'zh'
                      ? '保存观察并继续'
                      : 'Save observation and continue'
                    : locale === 'zh'
                      ? '保存结果反馈'
                      : 'Save outcome feedback'}
                </button>
              </>
            ) : null}
          </section>
        )}
        <details open={problem === null}>
          <summary>{locale === 'zh' ? '提出一个新问题' : 'Start a new question'}</summary>
          <label>
            {locale === 'zh' ? '问题类别' : 'Question type'}
            <select
              value={problemClass}
              disabled={busy}
              onChange={(event) => {
                setProblemClass(event.target.value as ProblemThread['problemClass']);
                createRequest.current = null;
              }}
            >
              <option value="GENERAL">{locale === 'zh' ? '一般问题' : 'General question'}</option>
              <option value="CHANGE_EXPLANATION_V1">{locale === 'zh' ? '变化解释' : 'Explain a change'}</option>
            </select>
          </label>
          <label>
            {locale === 'zh' ? '你想解释什么变化，或核对哪些证据？' : 'What change or evidence would you like to understand?'}
            <textarea
              value={question}
              maxLength={4000}
              disabled={busy}
              onChange={(event) => {
                setQuestion(event.target.value);
                createRequest.current = null;
              }}
            />
          </label>
          <ProblemSourcePicker
            locale={locale}
            selected={sourceRefs}
            disabled={busy}
            onChange={(refs) => {
              setSourceRefs(refs);
              createRequest.current = null;
            }}
          />
          <button type="button" disabled={busy || question.trim().length === 0} onClick={() => void create()}>
            {locale === 'zh' ? '保存问题' : 'Save question'}
          </button>
        </details>
        <section aria-label={locale === 'zh' ? '已有问题' : 'Saved questions'}>
          <ul className={styles.list}>
            {items.map((item) => (
              <li key={item.problemId}>
                <button
                  type="button"
                  aria-pressed={problemId === item.problemId}
                  disabled={busy}
                  onClick={() => {
                    selectProblem(item.problemId);
                    setError(null);
                  }}
                >
                  {item.question ?? (locale === 'zh' ? '问题内容已删除' : 'Question content removed')}
                </button>
              </li>
            ))}
          </ul>
          <div className={styles.actions}>
            <button type="button" disabled={busy || cursor === undefined} onClick={() => setCursor(undefined)}>
              {locale === 'zh' ? '问题首页' : 'First questions page'}
            </button>
            <button type="button" disabled={busy || nextCursor === null} onClick={() => setCursor(nextCursor!)}>
              {locale === 'zh' ? '下一页问题' : 'Next questions page'}
            </button>
          </div>
        </section>
      </fieldset>
      {problem === null ? null : (
        <ProblemAssociationPanel
          disabled={busy || recovery.pending}
          key={problem.problemId}
          problem={problem}
          locale={locale}
          onLockChange={setAssociationPending}
          onChanged={() => readProblem(problem.problemId)}
        />
      )}
      {recovery.pending ? (
        <button type="button" disabled={busy} onClick={() => void command()}>
          {locale === 'zh' ? '恢复上次提交结果' : 'Recover previous submission'}
        </button>
      ) : null}
    </section>
  );
}
