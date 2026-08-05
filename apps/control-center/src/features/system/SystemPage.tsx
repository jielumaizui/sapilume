import { useState } from 'react';
import {
  NEEDS_ATTENTION_REGISTRY,
  type AgentConnectionReasonEntry,
} from '@sapilume/core/agent-connection-contract';
import { ApiCommandError } from '../../api/authenticated-client';
import { routeForId } from '../../app/route-registry';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { dismissNeedsAttention } from './api';

export default function SystemPage() {
  const { session, refresh, refreshFailed } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('system');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  if (session === null) {
    return null;
  }

  const dismiss = async (issueId: string) => {
    setBusy(true);
    setFailed(false);
    try {
      await dismissNeedsAttention(issueId);
    } catch (error) {
      if (!(error instanceof ApiCommandError && error.code === 'NEEDS_ATTENTION_NOT_FOUND')) {
        setFailed(true);
        setBusy(false);
        return;
      }
    }
    try {
      await refresh();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">{route.label[locale]}</p>
          <h1>{route.title[locale]}</h1>
        </div>
      </header>
      {refreshFailed ? <p role="alert">{t('refreshFailed', locale)}</p> : null}

      <section className="surface-card" aria-labelledby="system-health-heading">
        <h2 id="system-health-heading">{t('homeStatusTitle', locale)}</h2>
        {session.diagnostics.failedJobs > 0 || session.needsAttention.length > 0 ? (
          <p className="status-attention">{t('statusNeedsAttention', locale)}</p>
        ) : (
          <p className="status-healthy">{t('statusHealthy', locale)}</p>
        )}
      </section>

      <section className="surface-card" aria-labelledby="needs-attention-heading">
        <h2 id="needs-attention-heading">{t('needsAttentionTitle', locale)}</h2>
        {session.needsAttention.length === 0 ? (
          <p className="hint">{t('needsAttentionEmpty', locale)}</p>
        ) : (
          <ul className="issue-list">
            {session.needsAttention.map((issue) => {
              const entry =
                (NEEDS_ATTENTION_REGISTRY as Record<string, AgentConnectionReasonEntry>)[
                  issue.code
                ]?.[locale];
              return (
                <li key={issue.issueId} className="issue-row">
                  <span>
                    {entry
                      ? `${entry.title} · ${entry.impact} · ${entry.action}（${issue.detail}）`
                      : `${issue.code} · ${issue.detail}`}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void dismiss(issue.issueId)}
                  >
                    {t('needsAttentionDismiss', locale)}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {failed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
      </section>

      <section className="surface-card" aria-labelledby="diagnostics-heading">
        <h2 id="diagnostics-heading">{t('diagnosticsTitle', locale)}</h2>
        <ul className="data-use-list">
          <li className="data-use-row">
            <span>{t('diagnosticsVersion', locale)}</span>
            <span>{session.diagnostics.coreVersion}</span>
          </li>
          <li className="data-use-row">
            <span>{t('diagnosticsPendingJobs', locale)}</span>
            <span>{session.diagnostics.pendingJobs}</span>
          </li>
          <li className="data-use-row">
            <span>{t('diagnosticsFailedJobs', locale)}</span>
            <span className={session.diagnostics.failedJobs > 0 ? 'status-attention' : undefined}>
              {session.diagnostics.failedJobs}
            </span>
          </li>
        </ul>
        {session.diagnostics.recentActivity.length === 0 ? null : (
          <ul className="issue-list">
            {session.diagnostics.recentActivity.map((entry) => (
              <li key={entry.entryId} className="issue-row">
                <span className="hint">
                  {entry.kind} · {entry.summary}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
