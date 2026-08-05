import type { Locale } from '@sapilume/core/user-control-contract';
import { STRINGS, type StringKey } from './messages';

export type { Locale } from '@sapilume/core/user-control-contract';
export { STRINGS, type StringKey } from './messages';

export function translate(key: StringKey, locale: Locale): string {
  const entry = (STRINGS as Partial<Record<string, Partial<Record<Locale, string>>>>)[key];
  const value = entry?.[locale];
  if (value !== undefined) return value;
  const marker = `[missing:${key}.${locale}]`;
  if (!import.meta.env.PROD) {
    throw new Error(`missing translation: ${key}.${locale}`);
  }
  return marker;
}

export function detectInitialLocale(): Locale {
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en';
}
