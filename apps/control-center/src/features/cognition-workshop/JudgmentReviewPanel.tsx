import type { JudgmentReviewCard, JudgmentReviewFindingView } from '@sapilume/core/control-center/judgment-contract';
import { useEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { judgmentClient } from '../../api/judgment-client';
import type { Locale } from '../../i18n';
import styles from './judgment-review-panel.module.css';

function safeWorkshopBoundary(): boolean {
  if (document.visibilityState !== 'visible' || !document.hasFocus() || document.querySelector('[role="dialog"]') !== null) return false;
  return (
    !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName ?? '') &&
    !(document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
  );
}

/** Workshop is the first controlled review surface; no card is mounted before a budgeted prepare. */
export function JudgmentReviewPanel({ locale, interactionBusy = false }: { readonly locale: Locale; readonly interactionBusy?: boolean }) {
  const [card, setCard] = useState<JudgmentReviewCard | null>(null);
  const [findings, setFindings] = useState<readonly JudgmentReviewFindingView[]>([]);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const confirming = useRef<string | null>(null);
  const answerCommand = useRef<string | null>(null);

  useEffect(() => {
    if (interactionBusy) return;
    const controller = new AbortController();
    setCard(null);
    setFindings([]);
    setSaved(false);
    setError(null);
    void judgmentClient
      .reviews(controller.signal)
      .then(async (cards) => {
        if (controller.signal.aborted) return;
        const first = cards[0];
        if (first === undefined) return;
        if (first.state === 'OFFERED') {
          setCard(first);
        } else if (['PENDING', 'ELIGIBLE', 'DEFERRED'].includes(first.state)) {
          const prepared = await judgmentClient.prepareReview(first.opportunityId, first.generation, safeWorkshopBoundary());
          if (!controller.signal.aborted && prepared.state === 'DELIVERY_UNCONFIRMED') setCard({ ...first, ...prepared });
        }
      })
      .catch(() => {
        // A background review read must not interrupt the ordinary Workshop.
      });
    void judgmentClient
      .reviewFindings(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setFindings(items);
      })
      .catch(() => {
        // Findings are an optional read projection, not a Workshop admission gate.
      });
    return () => controller.abort();
  }, [interactionBusy]);

  useEffect(() => {
    if (card?.state !== 'DELIVERY_UNCONFIRMED' || card.presentationRef === null || confirming.current === card.presentationRef) return;
    confirming.current = card.presentationRef;
    void judgmentClient.confirmReviewRender(card.opportunityId, card.generation, card.presentationRef).then(
      (confirmed) => setCard((current) => (current?.opportunityId === confirmed.opportunityId ? { ...current, ...confirmed } : current)),
      (failure: unknown) => setError(failure),
    );
  }, [card]);

  const answerReview = async () => {
    if (card?.state !== 'OFFERED' || answer.trim().length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const commandId = answerCommand.current ?? crypto.randomUUID();
      answerCommand.current = commandId;
      const result = await judgmentClient.answerReview(card.opportunityId, { expectedGeneration: card.generation, commandId, text: answer });
      if (result.state !== 'ANSWERED') throw new Error('JUDGMENT_REVIEW_ANSWER_NOT_SAVED');
      setCard(null);
      setSaved(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const settle = async (kind: 'snooze' | 'dismiss') => {
    if (card === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (kind === 'snooze') await judgmentClient.snoozeReview(card.opportunityId, card.generation);
      else await judgmentClient.dismissReview(card.opportunityId, card.generation);
      setCard(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const settings = await judgmentClient.settings();
      await judgmentClient.configure({
        p5Enabled: settings.p5Enabled,
        judgmentStandardFormationEnabled: settings.judgmentStandardFormationEnabled,
        proactiveReviewEnabled: false,
        expectedP5Revision: settings.p5Revision,
        expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
        expectedProactiveReviewRevision: settings.proactiveReviewRevision,
      });
      setCard(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const refreshFindings = async () => {
    setError(null);
    try {
      setFindings(await judgmentClient.reviewFindings());
    } catch (failure) {
      setError(failure);
    }
  };

  if (card === null && !saved && error === null && findings.length === 0) return null;
  return (
    <section className={styles.panel} aria-label={locale === 'zh' ? '主动复盘' : 'Proactive review'}>
      {card === null ? null : (
        <>
          <p className={styles.eyebrow}>{locale === 'zh' ? '判断 · 复盘' : 'JUDGMENT / REVIEW'}</p>
          <h2>
            {card.target.kind === 'OUTCOME_REF'
              ? locale === 'zh'
                ? '这次任务结果，有什么值得下次留意？'
                : 'What should you remember from this task outcome?'
              : card.reviewKind === 'TEMPORAL'
                ? locale === 'zh'
                  ? '这条判断到了复查时间，还适用吗？'
                  : 'This judgment is due for review. Does it still hold?'
                : locale === 'zh'
                  ? '这条判断还适用吗？'
                  : 'Does this judgment still hold?'}
          </h2>
          {card.normativeText === null ? null : <p>{card.normativeText}</p>}
          <p className={styles.note}>
            {card.target.kind === 'OUTCOME_REF'
              ? locale === 'zh'
                ? '你已明确报告任务结果。可以用自己的话补充，也可以稍后或忽略。'
                : 'You reported a task outcome. Add a note in your own words, or choose later or dismiss.'
              : card.reviewKind === 'TEMPORAL'
                ? locale === 'zh'
                  ? '这条判断的有效期已到。可以复核、稍后或忽略；到期不代表判断自动失效。'
                  : 'The review date has arrived. You can respond, defer, or dismiss; this does not automatically reject the judgment.'
                : locale === 'zh'
                  ? '你曾提出明确挑战。可用自己的话回答，也可以稍后或忽略。'
                  : 'You raised a specific challenge. Answer in your own words, or choose later or dismiss.'}
          </p>
          <label className={styles.answer}>
            <span>{locale === 'zh' ? '你的回答' : 'Your answer'}</span>
            <textarea
              value={answer}
              onChange={(event) => {
                setAnswer(event.target.value);
                answerCommand.current = null;
              }}
              maxLength={4_000}
              disabled={busy || card.state !== 'OFFERED'}
            />
          </label>
          <div className={styles.actions}>
            <button type="button" onClick={() => void answerReview()} disabled={busy || card.state !== 'OFFERED' || answer.trim().length === 0}>
              {locale === 'zh' ? '保存回答' : 'Save answer'}
            </button>
            <button type="button" onClick={() => void settle('snooze')} disabled={busy}>
              {locale === 'zh' ? '稍后' : 'Later'}
            </button>
            <button type="button" onClick={() => void settle('dismiss')} disabled={busy}>
              {locale === 'zh' ? '忽略' : 'Dismiss'}
            </button>
            <button type="button" onClick={() => void disable()} disabled={busy}>
              {locale === 'zh' ? '关闭此类复盘' : 'Disable these reviews'}
            </button>
          </div>
        </>
      )}
      {saved ? <p role="status">{locale === 'zh' ? '回答已保存，分析会在后台完成' : 'Answer saved; analysis continues in the background'}</p> : null}
      {saved ? (
        <button type="button" onClick={() => void refreshFindings()}>
          {locale === 'zh' ? '查看分析结果' : 'View finding'}
        </button>
      ) : null}
      {findings.length === 0 ? null : (
        <div aria-label={locale === 'zh' ? '复盘结论' : 'Review findings'}>
          <h3>{locale === 'zh' ? '最近的复盘结论' : 'Recent review findings'}</h3>
          <ul>
            {findings.map((finding) => (
              <li key={finding.findingId}>
                {finding.items.map((item, index) => (
                  <p key={index}>
                    {item.kind === 'MISSING'
                      ? locale === 'zh'
                        ? '缺少证据'
                        : 'Missing evidence'
                      : item.kind === 'OUTCOME_ONLY'
                        ? locale === 'zh'
                          ? '任务结果已记录'
                          : 'Task outcome noted'
                        : item.kind === 'INSUFFICIENT'
                          ? locale === 'zh'
                            ? '目前信息不足，无法形成判断'
                            : 'Not enough information to reach a finding'
                          : item.kind}
                    {item.requirementDescription === null ? null : `: ${item.requirementDescription}`}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
