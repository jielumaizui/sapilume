import { describe, expect, it } from 'vitest';
import { extractRetrievalTerms, RETRIEVAL_TERM_MAX_CHARS, RETRIEVAL_TERM_MAX_COUNT } from './retrieval-terms.js';

describe('retrieval term wire normalization', () => {
  it.each([
    ['ASCII boundary', 'a'.repeat(128)],
    ['ASCII boundary plus one', 'b'.repeat(129)],
    ['maximum query', 'abcdefghijklmnopqrstuvwxyz'.repeat(47).slice(0, 1_200)],
    ['unspaced Chinese', '检索'.repeat(600)],
    ['cwd-shaped token', `C:\\${'directory_'.repeat(160)}\\file-name`],
    ['astral letters', '𐐀'.repeat(65)],
    ['long explicit identifier', `nebula-${'x'.repeat(1500)}`],
  ])('emits only protocol-valid chunks for %s', (_label, query) => {
    const terms = extractRetrievalTerms(query);

    expect(terms.length).toBeGreaterThan(0);
    expect(terms.length).toBeLessThanOrEqual(RETRIEVAL_TERM_MAX_COUNT);
    expect(terms.every((term) => term.length >= 1 && term.length <= RETRIEVAL_TERM_MAX_CHARS)).toBe(true);
    expect(terms.every((term) => !/[\uD800-\uDBFF]$/u.test(term) && !/^[\uDC00-\uDFFF]/u.test(term))).toBe(true);
  });

  it('keeps the exact 64 boundary and safely splits a 65-character token', () => {
    expect(extractRetrievalTerms('a'.repeat(64))).toEqual(['a'.repeat(64)]);
    expect(extractRetrievalTerms('b'.repeat(65))).toEqual(['b'.repeat(64), 'b']);
  });
});
