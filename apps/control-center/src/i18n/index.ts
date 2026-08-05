import type { Locale } from '@sapilume/core/user-control-contract';
import { STRINGS, type StringKey } from './messages';

export type { Locale } from '@sapilume/core/user-control-contract';
export { STRINGS, type StringKey } from './messages';

export function translate(key: StringKey, locale: Locale): string {
  return STRINGS[key][locale];
}

export function detectInitialLocale(): Locale {
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en';
}
