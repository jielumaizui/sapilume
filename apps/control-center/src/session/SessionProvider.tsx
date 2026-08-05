import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type {
  AgentsCommandResponse,
  ControlCenterSession,
} from '@sapilume/core/control-center-contract';
import type {
  ProjectCommandResponse,
  UserControlState,
} from '@sapilume/core/user-control-contract';
import { fetchSession } from '../api/session-api';
import {
  replaceAgents as withAgents,
  replaceProjectCommand as withProjectCommand,
  replaceUserControl as withUserControl,
} from './session-state';

type SessionLoadState = 'loading' | 'ready' | 'failed';

interface SessionContextValue {
  session: ControlCenterSession | null;
  loadState: SessionLoadState;
  refreshFailed: boolean;
  refresh(): Promise<void>;
  replaceUserControl(next: UserControlState): void;
  replaceProjectCommand(result: ProjectCommandResponse): void;
  replaceAgents(result: AgentsCommandResponse): void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<ControlCenterSession | null>(null);
  const [loadState, setLoadState] = useState<SessionLoadState>('loading');
  const [refreshFailed, setRefreshFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await fetchSession();
      setSession(next);
      setLoadState('ready');
      setRefreshFailed(false);
    } catch (error) {
      if (session === null) {
        setLoadState('failed');
      } else {
        setRefreshFailed(true);
      }
      throw error;
    }
  }, [session]);

  useEffect(() => {
    void refresh().catch(() => undefined);
    // Initial loading is intentionally owned by the first refresh only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const replaceUserControl = useCallback((next: UserControlState) => {
    setSession((current) => (current === null ? current : withUserControl(current, next)));
  }, []);
  const replaceProjectCommand = useCallback((result: ProjectCommandResponse) => {
    setSession((current) => (current === null ? current : withProjectCommand(current, result)));
  }, []);
  const replaceAgents = useCallback((result: AgentsCommandResponse) => {
    setSession((current) => (current === null ? current : withAgents(current, result.agents)));
  }, []);

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      loadState,
      refreshFailed,
      refresh,
      replaceUserControl,
      replaceProjectCommand,
      replaceAgents,
    }),
    [
      loadState,
      refresh,
      refreshFailed,
      replaceAgents,
      replaceProjectCommand,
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
