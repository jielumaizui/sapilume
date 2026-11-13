import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_TOKENS = 250_000;
const MAX_CANDIDATES = 8;
const AST_METADATA = new Set(['start', 'end', 'loc', 'extra', 'leadingComments', 'innerComments', 'trailingComments', 'comments', 'tokens', 'errors']);

function parseContext(source, target) {
  if (Buffer.byteLength(source) > MAX_INPUT_BYTES) throw new Error('mutation context exceeds 2 MiB');
  const ast = parse(source, {
    sourceType: 'unambiguous',
    tokens: true,
    plugins: [...(/\.[cm]?tsx?$/u.test(target) ? ['typescript'] : []), ...(/\.[jt]sx$/u.test(target) ? ['jsx'] : [])],
  });
  const tokens = ast.tokens.filter((token) => typeof token.type !== 'string' && token.type.label !== 'eof');
  if (tokens.length > MAX_TOKENS) throw new Error('mutation context exceeds 250000 tokens');
  return {
    tokens: tokens.map((token) => ({ start: token.start, end: token.end, kind: token.type.label, text: source.slice(token.start, token.end) })),
    comments: ast.comments ?? [],
    // Compare source with the search refilled in context, never with the actual
    // mutation: a valid mutation is expected to change behavior.
    semanticAst: JSON.stringify(ast, (key, value) => (AST_METADATA.has(key) ? undefined : value)),
  };
}

function intersectsComment(comments, start, end) {
  return comments.some((comment) => comment.start < end && comment.end > start);
}

function contextRange(source, search, target) {
  if (Buffer.byteLength(search) > MAX_INPUT_BYTES || search.trim().length === 0) throw new Error('invalid mutation search');
  const original = parseContext(source, target);
  const needle = search.trim();
  const candidates = new Map();
  for (let index = 0; index < original.tokens.length; index += 1) {
    let offset = 0;
    for (let cursor = index; cursor < original.tokens.length; cursor += 1) {
      while (offset < needle.length && /\s/u.test(needle[offset])) offset += 1;
      const token = original.tokens[cursor];
      if (!needle.startsWith(token.text, offset)) break;
      offset += token.text.length;
      if (offset === needle.length) {
        const start = original.tokens[index].start;
        // Empty template quasis can share a byte boundary with the next token.
        // They must not turn one source range into multiple candidate contexts.
        candidates.set(`${start}:${token.end}`, { start, end: token.end });
        if (candidates.size > MAX_CANDIDATES) throw new Error('mutation search exceeds 8 candidate contexts');
        break;
      }
    }
  }
  const valid = [];
  const prefix = search.slice(0, search.length - search.trimStart().length);
  const suffix = search.slice(search.trimEnd().length);
  for (const candidate of candidates.values()) {
    if (intersectsComment(original.comments, candidate.start, candidate.end)) continue;
    const start = source.slice(candidate.start - prefix.length, candidate.start) === prefix ? candidate.start - prefix.length : candidate.start;
    const end = source.slice(candidate.end, candidate.end + suffix.length) === suffix ? candidate.end + suffix.length : candidate.end;
    const refill = source.slice(0, start) + search + source.slice(end);
    let parsed;
    try {
      parsed = parseContext(refill, target);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (intersectsComment(parsed.comments, start, start + search.length)) continue;
    if (
      original.semanticAst === parsed.semanticAst &&
      original.tokens.length === parsed.tokens.length &&
      original.tokens.every((token, index) => token.kind === parsed.tokens[index].kind && token.text === parsed.tokens[index].text)
    ) {
      valid.push({ start, end, retainedPrefix: start === candidate.start ? prefix : '', retainedSuffix: end === candidate.end ? suffix : '' });
    }
  }
  return valid.length === 1 ? valid[0] : valid.length === 0 ? null : 'NOT_UNIQUE';
}

try {
  const { source, search, target } = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify({ range: contextRange(source, search, target) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
}
