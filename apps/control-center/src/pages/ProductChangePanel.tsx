import {
  type CapabilityLearningView,
  type ProblemSourceRef,
  ProductChangeLearningRefSchema,
  productChangeMarkdown,
} from '@sapilume/core/control-center/capability-contract';
import { useState } from 'react';
import { Link } from 'react-router';
import { capabilityClient } from '../api/capability-client';
import { commandErrorText } from '../api/command-error';
import { ProblemSourcePicker } from '../features/cognition-workshop/ProblemSourcePicker';
import { useCommandRecovery } from '../hooks/useCommandRecovery';
import type { Locale } from '../i18n';
import styles from './improvements.module.css';

export function ProductChangeProposalLink({ state, result, locale }: { readonly state: string; readonly result: unknown; readonly locale: Locale }) {
  const parsed = ProductChangeLearningRefSchema.safeParse(state === 'INSUFFICIENT' ? result : null);
  return parsed.success ? (
    <p>
      <Link to={`/improvements?learning=${encodeURIComponent(parsed.data.learningAttemptId)}`}>
        {locale === 'zh' ? '查看产品改动提案' : 'View product change proposal'}
      </Link>
    </p>
  ) : null;
}

export function ProductChangePanel({
  detail,
  locale,
  onUpdated,
}: {
  readonly detail: CapabilityLearningView;
  readonly locale: Locale;
  readonly onUpdated: (next: CapabilityLearningView) => void;
}) {
  const [version, setVersion] = useState(''),
    [summary, setSummary] = useState(''),
    [refs, setRefs] = useState<ProblemSourceRef[]>([]);
  const [outcome, setOutcome] = useState<'IMPLEMENTATION_REPORTED' | 'FAILED'>('IMPLEMENTATION_REPORTED');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown | null>(null);
  const recovery = useCommandRecovery();
  const text = (zh: string, en: string) => (locale === 'zh' ? zh : en);
  const view = detail.productChange;
  if (view === null) return null;
  const download = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const current = await capabilityClient.learning(detail.learningAttemptId);
      onUpdated(current);
      if (current.productChange === null) throw new Error('CAPABILITY_PRODUCT_CHANGE_UNAVAILABLE');
      const url = URL.createObjectURL(new Blob([productChangeMarkdown(current.productChange)], { type: 'text/markdown;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `sapilume-product-change-${current.productChange.candidateId}.md`;
      document.body.append(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
      }
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  const submit = async () => {
    if (busy || version.trim() === '' || summary.trim() === '' || refs.length === 0) return;
    setBusy(true);
    const input = {
      requestId: crypto.randomUUID(),
      expectedRevision: detail.revision,
      developmentVersion: version.trim(),
      outcome,
      summary: summary.trim(),
      validationRefs: refs,
    };
    try {
      await recovery.run(async () => {
        onUpdated(await capabilityClient.linkProductChange(detail.learningAttemptId, input));
      });
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label={text('产品改动提案', 'Product change proposal')} aria-busy={busy}>
      <h3>{text('需要产品改动', 'Product change required')}</h3>
      <p>
        {text(
          '这个问题需要扩展当前产品。提案可下载给开发者接续；接续结果保存为关联记录，能力仍需独立验证。',
          'Download this product extension proposal for development. Linked results still need independent capability validation.',
        )}
      </p>
      <p>{view.proposal.problemSummary}</p>
      <dl>
        <dt>{text('现役负责模块', 'Current owner')}</dt>
        <dd>{view.proposal.owner}</dd>
        <dt>{text('使用方', 'Consumers')}</dt>
        <dd>{view.proposal.consumers.join(', ')}</dd>
        <dt>{text('最小功能合同', 'Minimum contract')}</dt>
        <dd>{view.proposal.minimumContract}</dd>
        <dt>{text('预期收益', 'Expected benefit')}</dt>
        <dd>{view.proposal.expectedBenefit}</dd>
        <dt>{text('影响范围', 'Effects')}</dt>
        <dd>{view.proposal.effectRange}</dd>
        <dt>{text('依据', 'Evidence')}</dt>
        <dd>{text(`${view.evidenceRefs.length} 条精确来源引用`, `${view.evidenceRefs.length} exact Source references`)}</dd>
      </dl>
      <h4>{text('需替换的路径', 'Paths to replace')}</h4>
      {view.proposal.replacementPaths.length === 0 ? (
        <p>{text('未指定已有路径', 'No existing path specified')}</p>
      ) : (
        <ul>
          {view.proposal.replacementPaths.map((path) => (
            <li key={path}>{path}</li>
          ))}
        </ul>
      )}
      <h4>{text('验证样例', 'Validation samples')}</h4>
      <ol>
        {view.proposal.testSamples.map((sample, index) => (
          <li key={`${index}:${sample.input}`}>
            <p>{sample.input}</p>
            <p>
              {text('预期：', 'Expected: ')}
              {sample.expected}
            </p>
          </li>
        ))}
      </ol>
      <button type="button" disabled={busy} onClick={() => void download()}>
        {text('下载开发提案', 'Download development proposal')}
      </button>
      {view.continuation === null ? null : (
        <p role="status">
          {view.continuation.developmentVersion}: {view.continuation.summary}
        </p>
      )}
      <fieldset className={styles.commandFields} disabled={busy || recovery.pending}>
        <h4>{text('关联开发结果', 'Link development result')}</h4>
        <label className={styles.field}>
          {text('开发版本', 'Development version')}
          <input value={version} maxLength={128} disabled={busy} onChange={(event) => setVersion(event.target.value)} />
        </label>
        <label className={styles.field}>
          {text('开发结果', 'Development outcome')}
          <select value={outcome} disabled={busy} onChange={(event) => setOutcome(event.target.value as typeof outcome)}>
            <option value="IMPLEMENTATION_REPORTED">{text('已实现，待独立验证', 'Implemented, independent validation pending')}</option>
            <option value="FAILED">{text('未完成', 'Failed')}</option>
          </select>
        </label>
        <label className={styles.field}>
          {text('结果说明', 'Result summary')}
          <textarea rows={3} value={summary} maxLength={600} disabled={busy} onChange={(event) => setSummary(event.target.value)} />
        </label>
        <ProblemSourcePicker purpose="VALIDATION" locale={locale} selected={refs} onChange={setRefs} disabled={busy} />
        <div className={styles.actions}>
          <button type="button" disabled={busy || version.trim() === '' || summary.trim() === '' || refs.length === 0} onClick={() => void submit()}>
            {text('关联验证资料与结果', 'Link validation evidence and result')}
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
              .then(() => setError(null), setError)
              .finally(() => setBusy(false));
          }}
        >
          {text('恢复上次提交结果', 'Recover previous submission')}
        </button>
      ) : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
