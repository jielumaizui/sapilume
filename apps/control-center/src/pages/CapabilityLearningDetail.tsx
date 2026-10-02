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

export function CapabilityLearningDetail({ id, locale }: { readonly id: string; readonly locale: Locale }) {
  const [loaded, setLoaded] = useState<{ id: string; detail: CapabilityLearningView } | null>(null);
  const detail = loaded?.id === id ? loaded.detail : null;
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const query = useMemo(() => ({ id, revision: refresh }), [id, refresh]);
  const active = detail !== null && ['BUILDING', 'TRAINING'].includes(detail.state);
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
  return (
    <section className={primitives.surfaceCard} aria-label={locale === 'zh' ? '能力学习预览' : 'Capability learning preview'} aria-busy={busy}>
      <h2>{locale === 'zh' ? '能力学习预览' : 'Capability learning preview'}</h2>
      <p>
        {locale === 'zh'
          ? '这是选定资料上的训练预览，尚未通过独立验证。通过独立验证并启用后，才能用于普通任务。'
          : [
              'This preview uses selected training evidence and has not passed independent validation.',
              'Independent validation and activation are required before ordinary task use.',
            ].join(' ')}
      </p>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      <p role="status">{detail === null ? (locale === 'zh' ? '正在读取' : 'Loading') : states[detail.state][locale === 'zh' ? 0 : 1]}</p>
      {detail?.explanation == null ? null : <p>{detail.explanation}</p>}
      {detail?.state === 'PREVIEW_READY' && detail.preview === null ? (
        <p>
          {locale === 'zh'
            ? '预览已不可读取：输入已失效或保留期已结束。'
            : 'The preview is unavailable because its inputs are invalid or its retention period has ended.'}
        </p>
      ) : null}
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
