import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  UI_PREFERENCES_STORAGE_KEY,
  parseUiPreferences,
  resolveMotion,
  resolveTheme,
  serializeUiPreferences,
  type ReduceMotionPreference,
  type ResolvedMotion,
  type ResolvedTheme,
  type TextScale,
  type ThemePreference,
  type UiPreferences,
} from './ui-preferences';

interface UiPreferencesContextValue {
  preferences: UiPreferences;
  resolvedTheme: ResolvedTheme;
  resolvedMotion: ResolvedMotion;
  setThemePreference(value: ThemePreference): void;
  setReduceMotion(value: ReduceMotionPreference): void;
  setTextScale(value: TextScale): void;
}

const UiPreferencesContext = createContext<UiPreferencesContextValue | null>(null);

function storedPreferences(): UiPreferences {
  try {
    return parseUiPreferences(window.localStorage.getItem(UI_PREFERENCES_STORAGE_KEY));
  } catch {
    return parseUiPreferences(null);
  }
}

function mediaMatches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query).matches
    : false;
}

function useMediaPreference(query: string): boolean {
  const [matches, setMatches] = useState(() => mediaMatches(query));

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return matches;
}

function pageVisibility(): 'visible' | 'hidden' {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
    ? 'visible'
    : 'hidden';
}

export function UiPreferencesProvider({ children }: { children: ReactNode }) {
  const [preferences, setPreferences] = useState<UiPreferences>(storedPreferences);
  const [visibility, setVisibility] = useState(pageVisibility);
  const systemPrefersMoon = useMediaPreference('(prefers-color-scheme: dark)');
  const systemRequiresReducedMotion = useMediaPreference('(prefers-reduced-motion: reduce)');
  const resolvedTheme = resolveTheme(preferences.themePreference, systemPrefersMoon);
  const resolvedMotion = resolveMotion(
    preferences.reduceMotion,
    systemRequiresReducedMotion,
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(
        UI_PREFERENCES_STORAGE_KEY,
        serializeUiPreferences(preferences),
      );
    } catch {
      // UI preferences remain usable for this page when browser storage is unavailable.
    }
  }, [preferences]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset['theme'] = resolvedTheme;
    root.dataset['motion'] = resolvedMotion;
    root.dataset['textScale'] = preferences.textScale;
    root.dataset['pageVisibility'] = visibility;
  }, [preferences.textScale, resolvedMotion, resolvedTheme, visibility]);

  useEffect(() => {
    const update = () => setVisibility(pageVisibility());
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const setThemePreference = useCallback((value: ThemePreference) => {
    setPreferences((current) => ({ ...current, themePreference: value }));
  }, []);
  const setReduceMotion = useCallback((value: ReduceMotionPreference) => {
    setPreferences((current) => ({ ...current, reduceMotion: value }));
  }, []);
  const setTextScale = useCallback((value: TextScale) => {
    setPreferences((current) => ({ ...current, textScale: value }));
  }, []);

  const value = useMemo<UiPreferencesContextValue>(
    () => ({
      preferences,
      resolvedTheme,
      resolvedMotion,
      setThemePreference,
      setReduceMotion,
      setTextScale,
    }),
    [
      preferences,
      resolvedMotion,
      resolvedTheme,
      setReduceMotion,
      setTextScale,
      setThemePreference,
    ],
  );

  return <UiPreferencesContext.Provider value={value}>{children}</UiPreferencesContext.Provider>;
}

export function useUiPreferences(): UiPreferencesContextValue {
  const value = useContext(UiPreferencesContext);
  if (value === null) {
    throw new Error('useUiPreferences must be used inside UiPreferencesProvider');
  }
  return value;
}
