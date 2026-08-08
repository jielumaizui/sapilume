import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  parseInspectorDescriptor,
  removeInspectorDescriptor,
  writeInspectorDescriptor,
  type InspectorDescriptor,
} from './inspector-model';

// Shared interaction service: features do not depend on app composition.
const INSPECTOR_HISTORY_STATE = 'sapilumeInspectorEntry';

interface InspectorContextValue {
  readonly descriptor: InspectorDescriptor | null;
  openInspector(
    descriptor: InspectorDescriptor,
    trigger?: HTMLElement | null,
    destinationPath?: string,
  ): void;
  closeInspector(): void;
}

const InspectorContext = createContext<InspectorContextValue | null>(null);

function searchPath(pathname: string, search: URLSearchParams, hash: string): string {
  const query = search.toString();
  return `${pathname}${query.length === 0 ? '' : `?${query}`}${hash}`;
}

export function InspectorProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const descriptor = useMemo(
    () => parseInspectorDescriptor(new URLSearchParams(location.search)),
    [location.search],
  );
  const previousDescriptor = useRef<InspectorDescriptor | null>(descriptor);
  const returnFocus = useRef<HTMLElement | null>(null);

  const openInspector = useCallback(
    (
      nextDescriptor: InspectorDescriptor,
      trigger?: HTMLElement | null,
      destinationPath?: string,
    ) => {
      returnFocus.current =
        trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      const search = writeInspectorDescriptor(
        new URLSearchParams(location.search),
        nextDescriptor,
      );
      const currentState =
        location.state !== null && typeof location.state === 'object' ? location.state : {};
      void navigate(searchPath(destinationPath ?? location.pathname, search, location.hash), {
        // A causal cross-view traversal is real browser history: Back restores
        // the prior Inspector and its underlying space. Same-view replacement
        // keeps incidental re-selection from growing an unbounded stack.
        replace: descriptor !== null && destinationPath === undefined,
        state: { ...currentState, [INSPECTOR_HISTORY_STATE]: true },
      });
    },
    [descriptor, location.hash, location.pathname, location.search, location.state, navigate],
  );

  const closeInspector = useCallback(() => {
    const state =
      location.state !== null && typeof location.state === 'object'
        ? (location.state as Record<string, unknown>)
        : null;
    if (state?.[INSPECTOR_HISTORY_STATE] === true) {
      void navigate(-1);
      return;
    }
    const search = removeInspectorDescriptor(new URLSearchParams(location.search));
    void navigate(searchPath(location.pathname, search, location.hash), {
      replace: true,
      state: location.state,
    });
  }, [location.hash, location.pathname, location.search, location.state, navigate]);

  useEffect(() => {
    if (previousDescriptor.current !== null && descriptor === null) {
      const target = returnFocus.current;
      returnFocus.current = null;
      if (target?.isConnected) {
        requestAnimationFrame(() => target.focus());
      }
    }
    previousDescriptor.current = descriptor;
  }, [descriptor]);

  const value = useMemo<InspectorContextValue>(
    () => ({ descriptor, openInspector, closeInspector }),
    [closeInspector, descriptor, openInspector],
  );

  return <InspectorContext.Provider value={value}>{children}</InspectorContext.Provider>;
}

export function useInspector(): InspectorContextValue {
  const value = useContext(InspectorContext);
  if (value === null) {
    throw new Error('useInspector must be used inside InspectorProvider');
  }
  return value;
}
