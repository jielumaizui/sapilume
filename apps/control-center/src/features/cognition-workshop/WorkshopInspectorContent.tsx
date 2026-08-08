import { useEffect, useState } from 'react';
import { controlCenterClient } from '../../api/control-center-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { useInspector } from '../../inspector/InspectorProvider';
import { pathForRoute } from '../../app/route-registry';

const STATE_LABELS = {
  received: 'workshopStateReceived',
  waiting_for_evidence: 'workshopStateWaiting',
  target_resolved: 'workshopStateTargetResolved',
  interpreting: 'workshopStateInterpreting',
  retry_pending: 'workshopStateRetry',
  applying: 'workshopStateApplying',
  completed: 'workshopStateCompleted',
  needs_target: 'workshopStateNeedsTarget',
  needs_scope: 'workshopStateNeedsScope',
  blocked_model_setup: 'workshopStateModelSetup',
  blocked_permission: 'workshopStatePermission',
  conflict: 'workshopStateConflict',
  failed: 'workshopStateFailed',
  discarded_deleted_generation: 'workshopStateDiscarded',
} as const;

export function WorkshopInspectorContent({ operationId }: { operationId: string }) {
  const { openInspector } = useInspector();
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof controlCenterClient.cognitionOperationDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  useEffect(() => {
    if (projectId === null) return;
    let active = true;
    const controller = new AbortController();
    void controlCenterClient.cognitionOperationDetail(operationId, projectId, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [operationId, projectId]);
  if (projectId === null) return <p>{t('cognitionProjectRequired', locale)}</p>;
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  return (
    <div className={inspector.stack}>
      <section>
        <h3>{t('workshopSourceEvidence', locale)}</h3>
        {detail.targetSpans.length === 0 ? <p>{t('workshopNoSourceEvidence', locale)}</p> : (
          <div className={inspector.linkList}>
            {detail.targetSpans.map((span, index) => (
              <button
                type="button"
                key={span.evidenceSpanId}
                onClick={(event) => openInspector(
                  {
                    kind: 'source',
                    id: span.sourceId,
                    evidenceSpanId: span.evidenceSpanId,
                  },
                  event.currentTarget,
                  pathForRoute('sources'),
                )}
              >
                {t('workshopOpenEvidenceSpan', locale).replace('{index}', String(index + 1))}
                <small>{span.lineStart === null ? span.evidenceSpanId : `${t('sourceLine', locale)} ${span.lineStart}${span.lineEnd === span.lineStart || span.lineEnd === null ? '' : `–${span.lineEnd}`}`}</small>
              </button>
            ))}
          </div>
        )}
      </section>
      <section>
        <h3>{t('workshopInterpretation', locale)}</h3>
        {detail.interpretations.length === 0 ? <p>{t('workshopNoInterpretation', locale)}</p> : detail.interpretations.map((item, index) => (
          <p key={index}>{item.proposedType} · {item.proposedScope} · {item.allowedInfluence.join(', ')}</p>
        ))}
      </section>
      <section>
        <h3>{t('workshopBoundary', locale)}</h3>
        <p>{t('detailOperationState', locale)}: {t(STATE_LABELS[detail.state as keyof typeof STATE_LABELS] ?? 'workshopAllStates', locale)}</p>
        <p>{detail.detailCode ?? '—'}</p>
      </section>
      <section>
        <h3>{t('workshopResult', locale)}</h3>
        <p>{detail.finalResult ?? '—'}</p>
      </section>
    </div>
  );
}
