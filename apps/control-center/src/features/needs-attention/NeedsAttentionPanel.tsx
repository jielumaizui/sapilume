import {
  NEEDS_ATTENTION_REGISTRY,
  type AgentConnectionReasonEntry,
} from '@sapilume/core/agent-connection-contract';
import type { NeedsAttentionIssue } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { useInspector } from '../../inspector/InspectorProvider';
import { translate as t } from '../../i18n';
import diagnostics from '../diagnostics/diagnostics.module.css';

export function NeedsAttentionPanel({
  issues,
  locale,
}: {
  issues: readonly NeedsAttentionIssue[];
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
        <StatusBadge tone={issues.length === 0 ? 'healthy' : 'attention'}>
          {issues.length}
        </StatusBadge>
      </header>
      {issues.length === 0 ? (
        <p className={diagnostics.empty}>{t('needsAttentionEmpty', locale)}</p>
      ) : (
        <ul className={diagnostics.timeline}>
          {issues.map((issue) => {
            const entry = (NEEDS_ATTENTION_REGISTRY as Record<string, AgentConnectionReasonEntry>)[
              issue.code
            ]?.[locale];
            return (
              <li key={issue.issueId}>
                <div>
                  <strong>{entry?.title ?? issue.code}</strong>
                  <span>{new Date(issue.updatedAtMs).toLocaleString(locale)}</span>
                </div>
                <button
                  type="button"
                  onClick={(event) =>
                    openInspector(
                      { kind: 'needs-attention', id: issue.issueId },
                      event.currentTarget,
                    )
                  }
                >
                  {t('viewDetails', locale)}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
