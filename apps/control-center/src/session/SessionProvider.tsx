import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentsCommandResponse, ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import type { UserControlState } from '@sapilume/core/user-control-contract';
import { ApiCommandError, classifySessionLoadFailure, type SessionLoadFailure } from '../api/transport';
import { systemClient } from '../api/system-client';
import { replaceAgents as withAgents, replaceDataUses as withDataUses, replaceUserControl as withUserControl, sessionIdentity } from './session-state';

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
  const [cacheMaintenanceRequest, setCacheMaintenanceRequest] = useState<{
    readonly epoch: number;
    readonly session: ControlCenterSession;
    readonly cacheVersion: number | null;
  } | null>(null);
  const hasStableSession = useRef(false);
  const sessionEpoch = useRef(0);
  const attentionRequest = useRef<{ cursor: string; epoch: number; request: Promise<boolean> } | null>(null);
  const identity = sessionIdentity(session);
  const committedIdentity = useRef(identity);
  useLayoutEffect(() => {
    committedIdentity.current = identity;
  }, [identity]);

  const refresh = useCallback(async () => {
    const epoch = ++sessionEpoch.current;
    let cacheVersion: number | null = null;
    try {
      cacheVersion = await (await import('../display-cache/indexed-display-cache')).displayCache.version();
    } catch {
      // Cache availability must not prevent loading the authoritative session.
    }
    if (sessionEpoch.current !== epoch) return;
    try {
      const next = await systemClient.loadSession();
      if (sessionEpoch.current !== epoch) return;
      setSession(next);
      hasStableSession.current = true;
      setLoadState('ready');
      setLoadFailure(null);
      setRefreshFailed(false);
      setRefreshedAtMs(Date.now());
      setCacheMaintenanceRequest({ epoch, session: next, cacheVersion });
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
    return () => {
      sessionEpoch.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    if (cacheMaintenanceRequest === null) return undefined;
    if (cacheMaintenanceRequest.cacheVersion === null) {
      setCacheMaintenanceFailed(true);
      return undefined;
    }
    const cacheVersion = cacheMaintenanceRequest.cacheVersion;
    const controller = new AbortController();
    let disposed = false;
    void import('../display-cache/read-model-cache')
      .then(async ({ reconcileSessionCache }) => {
        if (disposed || sessionEpoch.current !== cacheMaintenanceRequest.epoch) return;
        const adoptedVersion = await reconcileSessionCache(cacheMaintenanceRequest.session, cacheVersion, controller.signal);
        if (!disposed && sessionEpoch.current === cacheMaintenanceRequest.epoch) {
          setCacheMaintenanceFailed(adoptedVersion === null);
        }
      })
      .catch(() => {
        if (!disposed && sessionEpoch.current === cacheMaintenanceRequest.epoch) {
          setCacheMaintenanceFailed(true);
        }
      });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [cacheMaintenanceRequest]);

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
      void refresh()
        .catch(() => undefined)
        .finally(schedule);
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

  const replaceUserControl = useCallback(
    (next: UserControlState) => {
      if (committedIdentity.current !== identity) return;
      sessionEpoch.current += 1;
      setSession((current) => (current === null || sessionIdentity(current) !== identity ? current : withUserControl(current, next)));
    },
    [identity],
  );
  const replaceAgents = useCallback(
    (result: AgentsCommandResponse) => {
      if (committedIdentity.current !== identity) return;
      sessionEpoch.current += 1;
      setSession((current) => (current === null || sessionIdentity(current) !== identity ? current : withAgents(current, result)));
    },
    [identity],
  );
  const replaceDataUses = useCallback(
    (next: readonly DataUseOverview[]) => {
      if (committedIdentity.current !== identity) return;
      sessionEpoch.current += 1;
      setSession((current) => (current === null || sessionIdentity(current) !== identity ? current : withDataUses(current, next)));
    },
    [identity],
  );
  const loadMoreNeedsAttention = useCallback(async () => {
    const cursor = session?.needsAttention.nextCursor;
    if (cursor === null || cursor === undefined) return false;
    const epoch = sessionEpoch.current;
    if (attentionRequest.current?.cursor === cursor && attentionRequest.current.epoch === epoch) {
      return attentionRequest.current.request;
    }
    const request = systemClient
      .needsAttention(cursor)
      .then((page) => {
        if (sessionEpoch.current !== epoch) return false;
        setSession((current) => {
          if (sessionEpoch.current !== epoch || current === null || current.needsAttention.nextCursor !== cursor) return current;
          const seen = new Set(current.needsAttention.issues.map((issue) => issue.issueId));
          return {
            ...current,
            needsAttention: {
              issues: [...current.needsAttention.issues, ...page.issues.filter((issue) => !seen.has(issue.issueId))],
              totalCount: page.totalCount,
              nextCursor: page.nextCursor,
            },
          };
        });
        return page.issues.length > 0;
      })
      .catch(async (error: unknown) => {
        if (epoch !== sessionEpoch.current) return false;
        if (error instanceof ApiCommandError && error.code === 'NEEDS_ATTENTION_CURSOR_INVALID') {
          await refresh();
          return false;
        }
        throw error;
      })
      .finally(() => {
        if (attentionRequest.current?.request === request) attentionRequest.current = null;
      });
    attentionRequest.current = { cursor, epoch, request };
    return request;
  }, [refresh, session?.needsAttention.nextCursor]);

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      loadState,
      loadFailure,
      refreshFailed,
      cacheMaintenanceFailed,
      refresh,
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
