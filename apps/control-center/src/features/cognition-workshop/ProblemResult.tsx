import { AnalysisResultView } from './AnalysisResultView';
import type { CapabilityStatus } from '@sapilume/core/control-center/capability-contract';
import type { Locale } from '../../i18n';
import { useInspector } from '../../inspector/InspectorProvider';
import { executionStateLabel, problemFailureLabel } from './problem-labels';
import styles from './problem-analysis.module.css';

export function ProblemResult({ status, locale }: { readonly status: CapabilityStatus; readonly locale: Locale }) {
  const { openInspector } = useInspector();
  return (
    <section aria-label={locale === 'zh' ? '问题分析结果' : 'Problem analysis result'}>
      <div className={styles.actions}>
        <p role="status">{executionStateLabel(status.state, locale)}</p>
        <button type="button" onClick={(event) => openInspector({ kind: 'capability-execution', id: status.executionId }, event.currentTarget)}>
          {locale === 'zh' ? '查看步骤' : 'View steps'}
        </button>
      </div>
      {status.failureCode === null ? null : <p>{problemFailureLabel(status.failureCode, locale)}</p>}
      {status.state === 'SUCCEEDED' && status.output === null ? (
        <p>{locale === 'zh' ? '相关证据暂不可读，分析正文已关闭。' : 'The related evidence is unavailable; the analysis text is closed.'}</p>
      ) : null}
      {status.output === null ? null : (
        <>
          <p className={styles.note}>
            {locale === 'zh'
              ? `${status.analysisResult?.methodRef.kind !== 'LEARNED' ? '模型' : '方法'}生成的分析；实际问题是否解决，需要你的反馈。`
              : [
                  `${status.analysisResult?.methodRef.kind !== 'LEARNED' ? 'Model' : 'Method'}-generated analysis.`,
                  'Your feedback establishes whether the problem was solved.',
                ].join(' ')}
          </p>
          {status.analysisResult === null ? null : <AnalysisResultView result={status.analysisResult} locale={locale} />}
          <button
            type="button"
            onClick={(event) =>
              openInspector({ kind: 'source', id: status.output!.sourceId, evidenceSpanId: status.output!.evidenceSpanId }, event.currentTarget)
            }
          >
            {locale === 'zh' ? '查看生成来源' : 'View generated Source'}
          </button>
        </>
      )}
      <p>
        {locale === 'zh' ? '用户报告的效果：' : 'User-reported outcome: '}
        {status.outcomeState === 'SATISFIED'
          ? locale === 'zh'
            ? '已解决'
            : 'Solved'
          : status.outcomeState === 'UNSATISFIED'
            ? locale === 'zh'
              ? '未解决'
              : 'Unsolved'
            : locale === 'zh'
              ? '未知'
              : 'Unknown'}
      </p>
      <details>
        <summary>{locale === 'zh' ? '本次证据' : 'Evidence for this analysis'}</summary>
        <ul>
          {status.evidenceRefs.map((ref, index) => (
            <li key={ref.evidenceSpanId}>
              <button
                type="button"
                onClick={(event) => openInspector({ kind: 'source', id: ref.sourceId, evidenceSpanId: ref.evidenceSpanId }, event.currentTarget)}
              >
                {locale === 'zh' ? `证据 ${index + 1}` : `Evidence ${index + 1}`}
              </button>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
