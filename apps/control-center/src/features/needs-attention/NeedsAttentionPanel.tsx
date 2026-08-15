import {
  NEEDS_ATTENTION_REGISTRY,
  type NeedsAttentionReasonEntry,
} from '@sapilume/core/needs-attention-contract';
import type { NeedsAttentionIssue } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { VirtualWindow } from '../../components/VirtualWindow';
import { useInspector } from '../../inspector/InspectorProvider';
import { translate as t } from '../../i18n';
import diagnostics from '../diagnostics/diagnostics.module.css';

export function NeedsAttentionPanel({
  issues,
  totalCount,
  hasMore,
  loadingMore,
  onLoadMore,
  locale,
}: {
  issues: readonly NeedsAttentionIssue[];
  totalCount: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  locale: Locale;
}) {
  const { openInspector } = useInspector();
  return (
    <section className={diagnostics.compactSection} aria-labelledby="needs-attention-heading">
      <header className={diagnostics.sectionHeader}>
        <div>
          <p className={primitives.eyebrow}>{t('systemHealthSummary', locale)}</p>
          <h2 id="needs-attention-heading">{t('needsAttentionTitle', locale)}</h2>
        </div>
        <StatusBadge tone={totalCount === 0 ? 'healthy' : 'attention'}>
          {totalCount}
        </StatusBadge>
      </header>
      {totalCount === 0 ? (
        <p className={diagnostics.empty}>{t('needsAttentionEmpty', locale)}</p>
      ) : (
        <>
          <p className={diagnostics.pageSummary} role="status">
            {t('needsAttentionShowing', locale)
              .replace('{shown}', String(issues.length))
              .replace('{total}', String(totalCount))}
          </p>
          <VirtualWindow
            items={issues}
            rowHeight={72}
            viewportHeight={360}
            itemKey={(issue) => issue.issueId}
            ariaLabel={t('needsAttentionTitle', locale)}
            renderRow={(issue, _index, focus) => {
              const entry = (
                NEEDS_ATTENTION_REGISTRY as Record<string, NeedsAttentionReasonEntry>
              )[issue.code]?.[locale];
              return (
                <div className={diagnostics.attentionRow}>
                  <div>
                    <strong>{entry?.title ?? issue.code}</strong>
                    <span>{new Date(issue.updatedAtMs).toLocaleString(locale)}</span>
                  </div>
                  <button
                    type="button"
                    {...focus}
                    onClick={(event) =>
                      openInspector(
                        { kind: 'needs-attention', id: issue.issueId },
                        event.currentTarget,
                      )
                    }
                  >
                    {t('viewDetails', locale)}
                  </button>
                </div>
              );
            }}
          />
          {hasMore ? (
            <button type="button" disabled={loadingMore} onClick={onLoadMore}>
              {t(loadingMore ? 'loading' : 'needsAttentionLoadMore', locale)}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
