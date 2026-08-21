import type { ContextPackExplanationResponse } from '@sapilume/core/control-center/context-contract';
import { pathForRoute } from '../../app/route-paths';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useInspector } from '../../inspector/InspectorProvider';

export type ContextEvidenceItem = NonNullable<ContextPackExplanationResponse['decisions'][number]['item']>;

export function ContextEvidenceLinks({ item, locale }: { readonly item: ContextEvidenceItem; readonly locale: 'zh' | 'en' }) {
  const { openInspector } = useInspector();
  if (item.evidenceState === 'UNAVAILABLE_HISTORICAL') {
    return <p>{t('contextEvidenceHistoricalUnavailable', locale)}</p>;
  }
  return (
    <div className={inspector.actionRow}>
      {item.evidenceSpans.map((span, index) => (
        <button
          type="button"
          key={`${span.evidenceSpanId}:${span.linkRole}`}
          onClick={(event) =>
            openInspector(
              {
                kind: 'source',
                id: span.sourceId,
                evidenceSpanId: span.evidenceSpanId,
              },
              event.currentTarget,
              pathForRoute('sources'),
            )
          }
        >
          {t('contextEvidenceOpenExact', locale).replace('{index}', String(index + 1))} · {span.linkRole}
        </button>
      ))}
    </div>
  );
}
