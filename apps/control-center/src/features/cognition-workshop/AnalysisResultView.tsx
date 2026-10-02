import { useState } from 'react';
import type { AnalysisResult } from '@sapilume/core/control-center/capability-contract';
import type { Locale } from '../../i18n';
import { useInspector } from '../../inspector/InspectorProvider';
import { CapabilityResultView } from './CapabilityResultView';
import styles from './problem-analysis.module.css';

const claimLabels = {
  OBSERVED: { zh: '来源报告', en: 'Reported observation' },
  COMPUTED: { zh: '程序输出', en: 'Computed output' },
  HYPOTHESIS: { zh: '待验证解释', en: 'Unverified hypothesis' },
  UNKNOWN: { zh: '尚不确定', en: 'Unknown' },
} as const;

export function AnalysisResultView({ result, locale }: { readonly result: AnalysisResult; readonly locale: Locale }) {
  const { openInspector } = useInspector();
  const [expanded, setExpanded] = useState(false);
  const evidence = (spanId: string) => {
    const ref = result.evidenceRefs.find((item) => item.evidenceSpanId === spanId);
    return ref === undefined ? null : (
      <button key={spanId} type="button" onClick={(event) => openInspector({ kind: 'source', id: ref.sourceId, evidenceSpanId: spanId }, event.currentTarget)}>
        {locale === 'zh' ? '查看依据' : 'View evidence'}
      </button>
    );
  };
  return (
    <div className={styles.output}>
      <p>{result.summary}</p>
      <ol>
        {(expanded ? result.claims : result.claims.slice(0, 3)).map((claim, index) => (
          <li key={index}>
            <p>
              <strong>{claimLabels[claim.kind][locale]}</strong> · {claim.text}
            </p>
            {claim.evidenceRefs.map(evidence)}
          </li>
        ))}
      </ol>
      {result.claims.length <= 3 ? null : (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? (locale === 'zh' ? '收起其他判断' : 'Hide other claims') : locale === 'zh' ? '查看其他判断' : 'View other claims'}
        </button>
      )}
      {result.claims.every((claim) => claim.conditions.length === 0) ? null : (
        <section aria-label={locale === 'zh' ? '适用条件' : 'Conditions'}>
          <h3>{locale === 'zh' ? '适用条件' : 'Conditions'}</h3>
          <ul>
            {result.claims.flatMap((claim, index) =>
              claim.conditions.map((condition, ordinal) => (
                <li key={`${index}:${ordinal}`}>
                  {index + 1} · {condition}
                </li>
              )),
            )}
          </ul>
        </section>
      )}
      {result.counterEvidence.length === 0 ? null : (
        <section aria-label={locale === 'zh' ? '反例证据' : 'Counterevidence'}>
          <h3>{locale === 'zh' ? '反例证据' : 'Counterevidence'}</h3>
          <ul>
            {result.counterEvidence.map((item, index) => (
              <li key={index}>
                {locale === 'zh' ? '影响判断 ' : 'Affects claims '}
                {item.affectsClaimIndexes.map((ordinal) => ordinal + 1).join(', ')} · {evidence(item.evidenceRef)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {result.unresolved.length === 0 ? null : (
        <section aria-label={locale === 'zh' ? '仍不确定' : 'Unresolved'}>
          <h3>{locale === 'zh' ? '仍不确定' : 'Unresolved'}</h3>
          <ul>
            {result.unresolved.map((item, index) => (
              <li key={index}>
                {item.variable}
                <p>{item.whyItMatters}</p>
                {item.nextObservation === null ? null : (
                  <p>
                    {locale === 'zh' ? '下一步观察：' : 'Next observation: '}
                    {item.nextObservation}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {result.limits.length === 0 ? null : (
        <ul aria-label={locale === 'zh' ? '分析限制' : 'Analysis limits'}>
          {result.limits.map((limit, index) => (
            <li key={index}>{limit}</li>
          ))}
        </ul>
      )}
      {result.methodResult === null ? null : (
        <CapabilityResultView view={result.methodResult.view} output={result.methodResult.output} evidenceRefs={result.evidenceRefs} locale={locale} />
      )}
    </div>
  );
}
