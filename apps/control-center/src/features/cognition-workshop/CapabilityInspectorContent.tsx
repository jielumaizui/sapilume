import type { CapabilityStatus } from '@sapilume/core/control-center/capability-contract';
import { useEffect, useRef, useState } from 'react';
import { capabilityClient } from '../../api/capability-client';
import { commandErrorText } from '../../api/command-error';
import type { Locale } from '../../i18n';
import inspector from '../../components/inspector-content.module.css';
import { executionStateLabel, problemNodeLabels } from './problem-labels';

export function CapabilityInspectorContent({ executionId, locale }: { readonly executionId: string; readonly locale: Locale }) {
  const [status, setStatus] = useState<CapabilityStatus | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [revision, setRevision] = useState(0);
  const readIdentity = `${executionId}:${revision}`;
  const currentIdentity = useRef(readIdentity);
  currentIdentity.current = readIdentity;
  useEffect(() => {
    const controller = new AbortController();
    setStatus(null);
    setError(null);
    void capabilityClient.status(executionId, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted && currentIdentity.current === readIdentity) setStatus(value);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [executionId, readIdentity]);
  return (
    <div className={inspector.stack}>
      {status === null ? null : (
        <>
          <p>{executionStateLabel(status.state, locale)}</p>
          <p>
            {locale === 'zh' ? '内置基线方法' : 'Built-in baseline method'} · {status.methodVersion}
          </p>
          <ol>
            {status.steps.map((step) => (
              <li key={`${step.nodeId}:${step.attemptNo}`}>
                {problemNodeLabels[step.nodeId - 1]?.[locale]} · {locale === 'zh' ? '尝试' : 'Attempt'} {step.attemptNo} · {step.state}
              </li>
            ))}
          </ol>
          <p>{locale === 'zh' ? '分析完成不代表用户问题已解决。' : 'A completed analysis does not establish that the problem was solved.'}</p>
        </>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      <button type="button" onClick={() => setRevision((value) => value + 1)}>
        {locale === 'zh' ? '刷新步骤' : 'Refresh steps'}
      </button>
    </div>
  );
}
