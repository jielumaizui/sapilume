export const UI_PREFERENCES_STORAGE_KEY = 'sapilume.ui-preferences.v1';

export type ThemePreference = 'system' | 'dawn' | 'moon';
export type ReduceMotionPreference = 'system' | 'full' | 'reduced';
export type TextScale = '100' | '112.5' | '125' | '150' | '200';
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
const MOTION_PREFERENCES = new Set<ReduceMotionPreference>(['system', 'full', 'reduced']);
const TEXT_SCALES = new Set<TextScale>(['100', '112.5', '125', '150', '200']);

export function parseUiPreferences(raw: string | null): UiPreferences {
  if (raw === null) return { ...DEFAULT_UI_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_UI_PREFERENCES };
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      Object.keys(candidate).length !== 3 ||
      !THEMES.has(candidate['themePreference'] as ThemePreference) ||
      !MOTION_PREFERENCES.has(candidate['reduceMotion'] as ReduceMotionPreference) ||
      !TEXT_SCALES.has(candidate['textScale'] as TextScale)
    ) {
      return { ...DEFAULT_UI_PREFERENCES };
    }
    return {
      themePreference: candidate['themePreference'] as ThemePreference,
      reduceMotion: candidate['reduceMotion'] as ReduceMotionPreference,
      textScale: candidate['textScale'] as TextScale,
    };
  } catch {
    return { ...DEFAULT_UI_PREFERENCES };
  }
}

export function serializeUiPreferences(preferences: UiPreferences): string {
  return JSON.stringify({
    themePreference: preferences.themePreference,
    reduceMotion: preferences.reduceMotion,
    textScale: preferences.textScale,
  });
}

export function resolveTheme(preference: ThemePreference, systemPrefersMoon: boolean): ResolvedTheme {
  return preference === 'system' ? (systemPrefersMoon ? 'moon' : 'dawn') : preference;
}

export function resolveMotion(preference: ReduceMotionPreference, systemRequiresReducedMotion: boolean): ResolvedMotion {
  if (preference !== 'system') return preference;
  return systemRequiresReducedMotion ? 'reduced' : 'full';
}
