export const UI_PREFERENCES_STORAGE_KEY = 'sapilume.ui-preferences.v1';

export type ThemePreference = 'system' | 'dawn' | 'moon';
export type ReduceMotionPreference = 'system' | 'reduced';
export type TextScale = '100' | '112.5' | '125';
export type ResolvedTheme = Exclude<ThemePreference, 'system'>;
export type ResolvedMotion = 'full' | 'reduced';

export interface UiPreferences {
  themePreference: ThemePreference;
  reduceMotion: ReduceMotionPreference;
  textScale: TextScale;
}

export const DEFAULT_UI_PREFERENCES: Readonly<UiPreferences> = {
  themePreference: 'system',
  reduceMotion: 'system',
  textScale: '100',
};

const THEMES = new Set<ThemePreference>(['system', 'dawn', 'moon']);
const MOTION_PREFERENCES = new Set<ReduceMotionPreference>(['system', 'reduced']);
const TEXT_SCALES = new Set<TextScale>(['100', '112.5', '125']);

function storedValue(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function oneOf<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === 'string' && allowed.has(value as T) ? (value as T) : fallback;
}

export function parseUiPreferences(raw: string | null): UiPreferences {
  let candidate: Record<string, unknown> = {};
  if (raw !== null) {
    try {
      candidate = storedValue(JSON.parse(raw) as unknown);
    } catch {
      candidate = {};
    }
  }
  return {
    themePreference: oneOf(
      candidate['themePreference'],
      THEMES,
      DEFAULT_UI_PREFERENCES.themePreference,
    ),
    reduceMotion: oneOf(
      candidate['reduceMotion'],
      MOTION_PREFERENCES,
      DEFAULT_UI_PREFERENCES.reduceMotion,
    ),
    textScale: oneOf(candidate['textScale'], TEXT_SCALES, DEFAULT_UI_PREFERENCES.textScale),
  };
}

export function serializeUiPreferences(preferences: UiPreferences): string {
  return JSON.stringify({
    themePreference: preferences.themePreference,
    reduceMotion: preferences.reduceMotion,
    textScale: preferences.textScale,
  });
}

export function resolveTheme(
  preference: ThemePreference,
  systemPrefersMoon: boolean,
): ResolvedTheme {
  return preference === 'system' ? (systemPrefersMoon ? 'moon' : 'dawn') : preference;
}

export function resolveMotion(
  preference: ReduceMotionPreference,
  systemRequiresReducedMotion: boolean,
): ResolvedMotion {
  return systemRequiresReducedMotion || preference === 'reduced' ? 'reduced' : 'full';
}
