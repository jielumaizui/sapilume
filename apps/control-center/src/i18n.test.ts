import { describe, expect, it } from 'vitest';
import { STRINGS, translate, type StringKey } from './i18n';
import { JUDGMENT_STANDARD_STRINGS, translateJudgmentStandard } from './i18n/judgment-standard';

describe('bilingual string registry', () => {
  it('provides non-empty Chinese and English text for every key', () => {
    for (const [key, entry] of Object.entries({ ...STRINGS, ...JUDGMENT_STANDARD_STRINGS })) {
      expect(entry.zh.length, `${key}.zh`).toBeGreaterThan(0);
      expect(entry.en.length, `${key}.en`).toBeGreaterThan(0);
    }
  });

  it('translates the lazy judgment-standard registry without adding it to the startup registry', () => {
    expect(translateJudgmentStandard('judgmentEditorTitle', 'zh')).toBe('判断标准');
    expect('judgmentEditorTitle' in STRINGS).toBe(false);
  });

  it('fails visibly when development code asks for a missing translation', () => {
    expect(() => translate('missing-key' as StringKey, 'en')).toThrow('missing translation: missing-key.en');
  });
});
