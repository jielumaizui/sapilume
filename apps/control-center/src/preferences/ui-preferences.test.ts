import { describe, expect, it } from 'vitest';
import { DEFAULT_UI_PREFERENCES, parseUiPreferences, resolveMotion, resolveTheme, serializeUiPreferences } from './ui-preferences';

describe('UI preferences', () => {
  it('uses safe defaults when storage is absent or corrupt', () => {
    expect(parseUiPreferences(null)).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences('{broken')).toEqual(DEFAULT_UI_PREFERENCES);
    expect(parseUiPreferences('null')).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it('resets the whole object when any field is invalid or unknown', () => {
    expect(
      parseUiPreferences(
        JSON.stringify({
          themePreference: 'moon',
          reduceMotion: 'fast',
          textScale: '125',
          businessState: 'must-not-enter-ui-preferences',
        }),
      ),
    ).toEqual(DEFAULT_UI_PREFERENCES);
    expect(
      parseUiPreferences(
        JSON.stringify({
          themePreference: 'moon',
          reduceMotion: 'reduced',
          textScale: '125',
          businessState: 'must-not-enter-ui-preferences',
        }),
      ),
    ).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it('serializes only the versioned preference contract', () => {
    expect(
      JSON.parse(
        serializeUiPreferences({
          themePreference: 'dawn',
          reduceMotion: 'reduced',
          textScale: '112.5',
        }),
      ),
    ).toEqual({
      themePreference: 'dawn',
      reduceMotion: 'reduced',
      textScale: '112.5',
    });
  });

  it('retains the 150% and 200% text options', () => {
    for (const textScale of ['150', '200'] as const) {
      const saved = serializeUiPreferences({ themePreference: 'moon', reduceMotion: 'reduced', textScale });
      expect(parseUiPreferences(saved).textScale).toBe(textScale);
    }
  });

  it('resolves system preferences without replacing the saved preference', () => {
    expect(resolveTheme('system', false)).toBe('dawn');
    expect(resolveTheme('system', true)).toBe('moon');
    expect(resolveTheme('dawn', true)).toBe('dawn');
    expect(resolveMotion('system', true)).toBe('reduced');
    expect(resolveMotion('system', false)).toBe('full');
    expect(resolveMotion('reduced', false)).toBe('reduced');
    expect(resolveMotion('full', true)).toBe('full');
  });
});
