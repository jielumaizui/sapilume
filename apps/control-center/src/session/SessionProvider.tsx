import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AgentsCommandResponse,
  ControlCenterSession,
  DiagnosticsRecheckResponse,
} from '@sapilume/core/control-center/system-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import type { UserControlState } from '@sapilume/core/user-control-contract';
import {
  ApiCommandError,
  classifySessionLoadFailure,
  type SessionLoadFailure,
} from '../api/transport';
import { systemClient } from '../api/system-client';
import { reconcileSessionCache } from '../display-cache/read-model-cache';
import {
  replaceAgents as withAgents,
  replaceDataUses as withDataUses,
  replaceUserControl as withUserControl,
} from './session-state';

type SessionLoadState = 'loading' | 'ready' | 'failed';
const SESSION_REVALIDATE_MS = 15_000;

interface SessionContextValue {
  session: ControlCenterSession | null;
  loadState: SessionLoadState;
  loadFailure: SessionLoadFailure | null;
  refreshFailed: boolean;
  cacheMaintenanceFailed: boolean;
  /** Browser receipt time for the latest Core-confirmed snapshot. */
  refreshedAtMs: number | null;
  refresh(): Promise<void>;
  runDiagnosticsChecks(): Promise<DiagnosticsRecheckResponse>;
  loadMoreNeedsAttention(): Promise<boolean>;
  replaceUserControl(next: UserControlState): void;
  replaceAgents(result: AgentsCommandResponse): void;
  replaceDataUses(next: readonly DataUseOverview[]): void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<ControlCenterSession | null>(null);
  const [loadState, setLoadState] = useState<SessionLoadState>('loading');
  const [loadFailure, setLoadFailure] = useState<SessionLoadFailure | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [cacheMaintenanceFailed, setCacheMaintenanceFailed] = useState(false);
  const [refreshedAtMs, setRefreshedAtMs] = useState<number | null>(null);
  const hasStableSession = useRef(false);
  const sessionEpoch = useRef(0);
  const attentionRequest = useRef<{ cursor: string; request: Promise<boolean> } | null>(null);

  const refresh = useCallback(async () => {
    const epoch = ++sessionEpoch.current;
    try {
      const next = await systemClient.loadSession();
      if (sessionEpoch.current !== epoch) return;
      try {
        await reconcileSessionCache(next);
        if (sessionEpoch.current !== epoch) return;
        setCacheMaintenanceFailed(false);
      } catch {
        if (sessionEpoch.current !== epoch) return;
        setCacheMaintenanceFailed(true);
      }
      setSession(next);
      hasStableSession.current = true;
      setLoadState('ready');
      setLoadFailure(null);
      setRefreshFailed(false);
      setRefreshedAtMs(Date.now());
    } catch (error) {
      if (sessionEpoch.current !== epoch) return;
      if (!hasStableSession.current) {
        setLoadFailure(classifySessionLoadFailure(error));
        setLoadState('failed');
      } else {
        setRefreshFailed(true);
      }
      throw error;
    }
  }, []);

  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [refresh]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const clearTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const schedule = () => {
      clearTimer();
      if (!disposed && document.visibilityState === 'visible') {
        timer = setTimeout(revalidate, SESSION_REVALIDATE_MS);
      }
    };
    const revalidate = () => {
      if (disposed || document.visibilityState !== 'visible') return;
      clearTimer();
      void refresh().catch(() => undefined).finally(schedule);
    };
    const visibilityChanged = () => {
      if (document.visibilityState === 'visible') revalidate();
      else clearTimer();
    };
    schedule();
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('focus', revalidate);
    return () => {
      disposed = true;
      clearTimer();
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('focus', revalidate);
    };
  }, [refresh]);

  const replaceUserControl = useCallback((next: UserControlState) => {
    sessionEpoch.current += 1;
    setSession((current) => (current === null ? current : withUserControl(current, next)));
  }, []);
  const replaceAgents = useCallback((result: AgentsCommandResponse) => {
    sessionEpoch.current += 1;
    setSession((current) => (current === null ? current : withAgents(current, result)));
  }, []);
  const replaceDataUses = useCallback((next: readonly DataUseOverview[]) => {
    sessionEpoch.current += 1;
    setSession((current) => (current === null ? current : withDataUses(current, next)));
  }, []);
  const runDiagnosticsChecks = useCallback(async () => {
    const epoch = ++sessionEpoch.current;
    const receipt = await systemClient.recheckDiagnostics();
    if (sessionEpoch.current !== epoch) return receipt;
    setSession((current) => current === null
      ? current
      : { ...current, diagnostics: receipt.diagnostics });
    setRefreshFailed(false);
    setRefreshedAtMs(receipt.checkedAtMs);
    return receipt;
  }, []);
  const loadMoreNeedsAttention = useCallback(async () => {
    const cursor = session?.needsAttention.nextCursor;
    if (cursor === null || cursor === undefined) return false;
    if (attentionRequest.current?.cursor === cursor) return attentionRequest.current.request;
    const epoch = sessionEpoch.current;
    const request = systemClient.needsAttention(cursor).then((page) => {
      setSession((current) => {
        if (sessionEpoch.current !== epoch || current === null
          || current.needsAttention.nextCursor !== cursor) return current;
        const seen = new Set(current.needsAttention.issues.map((issue) => issue.issueId));
        return {
          ...current,
          needsAttention: {
            issues: [
              ...current.needsAttention.issues,
              ...page.issues.filter((issue) => !seen.has(issue.issueId)),
            ],
            totalCount: page.totalCount,
            nextCursor: page.nextCursor,
          },
        };
      });
      return page.issues.length > 0;
    });
    attentionRequest.current = { cursor, request };
    try {
      return await request;
    } catch (error) {
      if (error instanceof ApiCommandError && error.code === 'NEEDS_ATTENTION_CURSOR_INVALID') {
        await refresh();
        return false;
      }
      throw error;
    } finally {
      if (attentionRequest.current?.request === request) attentionRequest.current = null;
    }
  }, [refresh, session?.needsAttention.nextCursor]);

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      loadState,
      loadFailure,
      refreshFailed,
      cacheMaintenanceFailed,
      refresh,
      runDiagnosticsChecks,
      loadMoreNeedsAttention,
      replaceUserControl,
      replaceAgents,
      replaceDataUses,
      refreshedAtMs,
    }),
    [
      loadState,
      loadFailure,
      refresh,
      runDiagnosticsChecks,
      loadMoreNeedsAttention,
      refreshFailed,
      cacheMaintenanceFailed,
      refreshedAtMs,
      replaceAgents,
      replaceDataUses,
      replaceUserControl,
      session,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) {
    throw new Error('useSession must be used inside SessionProvider');
  }
  return value;
}
