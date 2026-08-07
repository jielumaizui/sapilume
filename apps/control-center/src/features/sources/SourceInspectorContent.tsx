import { useEffect, useState } from 'react';
import { controlCenterClient } from '../../api/control-center-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';

export function SourceInspectorContent({ sourceId }: { sourceId: string }) {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof controlCenterClient.sourceDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);

  useEffect(() => {
    if (projectId === null) return;
    let active = true;
    const controller = new AbortController();
    void controlCenterClient.sourceDetail(sourceId, projectId, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectId, sourceId]);

  if (projectId === null) return <p>{t('cognitionProjectRequired', locale)}</p>;
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  return (
    <div className={inspector.stack}>
      <dl className={inspector.factList}>
        <dt>{t('detailRevision', locale)}</dt><dd>{detail.latestRevision.revisionSeq}</dd>
        <dt>{t('detailSourceSpans', locale)}</dt><dd>{detail.spans.length}</dd>
      </dl>
      {detail.spans.map((span) => (
        <section key={span.evidenceSpanId}>
          <h3>{span.role}</h3>
          <p>{span.quote}</p>
        </section>
      ))}
    </div>
  );
}
