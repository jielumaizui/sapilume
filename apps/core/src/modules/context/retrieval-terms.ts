export const RETRIEVAL_TERMS_VERSION = 'retrieval-terms-v2';
export const RETRIEVAL_TERM_MAX_CHARS = 64;
export const RETRIEVAL_TERM_MAX_COUNT = 32;

const words = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
const stopWords = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'for',
  'is',
  'are',
  'it',
  'this',
  'that',
  '的',
  '了',
  '吗',
  '呢',
  '和',
  '与',
  '是',
]);
const negation = /^(?:not|never|no|without|不要|不|未|不是|不能|禁止|别|无)$/u;

function boundedTermChunks(term: string): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < term.length; ) {
    let end = Math.min(offset + RETRIEVAL_TERM_MAX_CHARS, term.length);
    const lastCodeUnit = term.charCodeAt(end - 1);
    if (end < term.length && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end -= 1;
    chunks.push(term.slice(offset, end));
    offset = end;
  }
  return chunks;
}

/** One Unicode normalization path; rare words and final corrections survive common preambles. */
export function extractRetrievalTerms(text: string): string[] {
  const normalized = text.normalize('NFC').toLocaleLowerCase('en-US');
  const terms = new Map<string, { count: number; last: number; priority: number }>();
  const add = (term: string, index: number, priority: number) => {
    const old = terms.get(term);
    terms.set(term, { count: (old?.count ?? 0) + 1, last: index, priority: Math.min(priority, old?.priority ?? priority) });
  };
  for (const match of normalized.matchAll(/\b\d{4}-\d{2}-\d{2}\b|\b[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+\b/gu)) {
    for (const term of boundedTermChunks(match[0])) add(term, match.index, 1);
  }
  for (const item of words.segment(normalized)) {
    if (!item.isWordLike || stopWords.has(item.segment)) continue;
    for (const term of boundedTermChunks(item.segment)) add(term, item.index, negation.test(term) ? 0 : 2);
  }
  return [...terms]
    .sort((left, right) => left[1].priority - right[1].priority || left[1].count - right[1].count || right[1].last - left[1].last)
    .slice(0, RETRIEVAL_TERM_MAX_COUNT)
    .map(([term]) => term);
}
