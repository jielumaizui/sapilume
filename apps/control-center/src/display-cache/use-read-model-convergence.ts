import { useEffect, useState } from 'react';

const READ_MODEL_CONVERGENCE_POLL_MS = 250;

/**
 * Re-reads a rebuildable projection only while its canonical status says that
 * owner work is still converging. A settled request owns at most one next-read
 * timer; an in-flight read, query change or unmount cancels that timer.
 * CURRENT/DEGRADED/FAILED states stop polling without inventing repair writes.
 */
export function useReadModelConvergence(
  readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED' | null,
  busy: boolean,
  queryIdentity: string,
  retryAfterMs = READ_MODEL_CONVERGENCE_POLL_MS,
): { readonly revision: number; readonly visible: boolean } {
  const [revision, setRevision] = useState(0);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    void queryIdentity;
    void revision;
    if (readiness !== 'UPDATING' || busy || !visible) return undefined;
    const timer = window.setTimeout(() => setRevision((current) => current + 1), retryAfterMs);
    return () => window.clearTimeout(timer);
  }, [busy, queryIdentity, readiness, retryAfterMs, revision, visible]);
  return { revision, visible };
}
