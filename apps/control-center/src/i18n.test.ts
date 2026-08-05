import { describe, expect, it } from 'vitest';
import { STRINGS, translate, type StringKey } from './i18n';

describe('bilingual string registry', () => {
  it('provides non-empty Chinese and English text for every key', () => {
    for (const [key, entry] of Object.entries(STRINGS)) {
      expect(entry.zh.length, `${key}.zh`).toBeGreaterThan(0);
      expect(entry.en.length, `${key}.en`).toBeGreaterThan(0);
    }
  });

  it('fails visibly when development code asks for a missing translation', () => {
    expect(() => translate('missing-key' as StringKey, 'en')).toThrow(
      'missing translation: missing-key.en',
    );
  });
});
