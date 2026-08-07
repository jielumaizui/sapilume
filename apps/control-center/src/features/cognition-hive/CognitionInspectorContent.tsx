import { useEffect, useState } from 'react';
import { controlCenterClient } from '../../api/control-center-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';

export function CognitionInspectorContent({ cognitionId }: { cognitionId: string }) {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof controlCenterClient.cognitionDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  useEffect(() => {
    if (projectId === null) return;
    let active = true;
    const controller = new AbortController();
    void controlCenterClient.cognitionDetail(cognitionId, projectId, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [cognitionId, projectId]);
  if (projectId === null) return <p>{t('cognitionProjectRequired', locale)}</p>;
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  return (
    <div className={inspector.stack}>
      <p>{detail.statement}</p>
      <dl className={inspector.factList}>
        <dt>{t('detailType', locale)}</dt><dd>{detail.type}</dd>
        <dt>{t('detailScope', locale)}</dt><dd>{detail.effectiveScope}</dd>
        <dt>{t('detailInfluence', locale)}</dt><dd>{detail.allowedInfluence.join(', ')}</dd>
        <dt>{t('detailSources', locale)}</dt><dd>{detail.sourceIds.length}</dd>
      </dl>
    </div>
  );
}
