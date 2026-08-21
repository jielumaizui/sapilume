import { useEffect, useState } from 'react';

const READ_MODEL_CONVERGENCE_POLL_MS = 250;

/**
 * Re-reads a rebuildable projection only while its canonical status says that
 * owner work is still converging. One component owns at most one timer, and
 * CURRENT/DEGRADED/FAILED states stop polling without inventing repair writes.
 */
export function useReadModelConvergenceRevision(
  readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED' | null,
): number {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (readiness !== 'UPDATING') return undefined;
    const timer = window.setTimeout(() => setRevision((current) => current + 1), READ_MODEL_CONVERGENCE_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [readiness, revision]);
  return revision;
}
