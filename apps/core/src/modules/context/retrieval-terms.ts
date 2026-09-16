export const RETRIEVAL_QUERY_MAX_CHARS = 1_200;
export const RETRIEVAL_TERMS_VERSION = 'retrieval-terms-v1';
export const RETRIEVAL_TERM_MAX_CHARS = 128;
export const RETRIEVAL_TERM_MAX_COUNT = 12;

function boundedTermChunks(term: string): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < term.length) {
    let end = Math.min(offset + RETRIEVAL_TERM_MAX_CHARS, term.length);
    const lastCodeUnit = term.charCodeAt(end - 1);
    if (end < term.length && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end -= 1;
    chunks.push(term.slice(offset, end));
    offset = end;
  }
  return chunks;
}

/** The one query-to-worker-term normalization owner for Context and Search. */
export function extractRetrievalTerms(text: string): string[] {
  const tokens =
    text
      .normalize('NFC')
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  return [...new Set(tokens.flatMap(boundedTermChunks))].slice(0, RETRIEVAL_TERM_MAX_COUNT);
}
