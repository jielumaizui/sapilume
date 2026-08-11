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

  const refresh = useCallback(async () => {
    try {
      const next = await systemClient.loadSession();
      try {
        await reconcileSessionCache(next);
        setCacheMaintenanceFailed(false);
      } catch {
        setCacheMaintenanceFailed(true);
      }
      setSession(next);
      hasStableSession.current = true;
      setLoadState('ready');
      setLoadFailure(null);
      setRefreshFailed(false);
      setRefreshedAtMs(Date.now());
    } catch (error) {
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

  const replaceUserControl = useCallback((next: UserControlState) => {
    setSession((current) => (current === null ? current : withUserControl(current, next)));
  }, []);
  const replaceAgents = useCallback((result: AgentsCommandResponse) => {
    setSession((current) => (current === null ? current : withAgents(current, result)));
  }, []);
  const replaceDataUses = useCallback((next: readonly DataUseOverview[]) => {
    setSession((current) => (current === null ? current : withDataUses(current, next)));
  }, []);
  const runDiagnosticsChecks = useCallback(async () => {
    const receipt = await systemClient.recheckDiagnostics();
    setSession((current) => current === null
      ? current
      : { ...current, diagnostics: receipt.diagnostics });
    setRefreshFailed(false);
    setRefreshedAtMs(receipt.checkedAtMs);
    return receipt;
  }, []);

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      loadState,
      loadFailure,
      refreshFailed,
      cacheMaintenanceFailed,
      refresh,
      runDiagnosticsChecks,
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
