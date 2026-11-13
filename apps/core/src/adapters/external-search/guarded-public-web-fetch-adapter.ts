import { isUtf8 } from 'node:buffer';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { SourceParserId } from '../../modules/source-evidence/source-import-formats.js';
import type { OfficeParsePort, SourceParseWarning } from '../../modules/source-evidence/source-parsers.js';
import { SourceParserRegistry } from '../../modules/source-evidence/source-parsers.js';
import { PublicWebPolicyError } from './public-web-policy.js';
import { type PublicWebPolicy, type PublicWebSendFact, type PublicWebTransport, type PublicWebTransportResponse } from './public-web-transport.js';

export type GuardedFetchOutcome =
  | {
      readonly outcome: 'READABLE';
      readonly sendFact: 'RESPONSE_RECEIVED';
      readonly finalUrl: string;
      readonly mediaType: 'text/html' | 'text/plain' | 'application/pdf';
      readonly parserId: SourceParserId;
      readonly parserVersion: number;
      readonly licensingClass: 'DECLARED_CC0';
      readonly originalBytes: Buffer;
      readonly canonicalBytes: Buffer;
      readonly warnings: readonly SourceParseWarning[];
      readonly redirectCount: number;
    }
  | {
      readonly outcome: 'REJECTED' | 'FAILED';
      readonly code: string;
      readonly sendFact: PublicWebSendFact;
      readonly transportFailure: { readonly error: unknown } | null;
    };

function mediaType(value: string | undefined): 'text/html' | 'text/plain' | 'application/pdf' | null {
  const canonical = value?.split(';', 1)[0]?.trim().toLowerCase();
  return canonical === 'text/html' || canonical === 'text/plain' || canonical === 'application/pdf' ? canonical : null;
}

function parserInput(type: 'text/html' | 'text/plain' | 'application/pdf'): { fileName: string; declaredMimeType: string } {
  if (type === 'text/html') return { fileName: 'external.html', declaredMimeType: type };
  if (type === 'application/pdf') return { fileName: 'external.pdf', declaredMimeType: type };
  return { fileName: 'external.txt', declaredMimeType: type };
}

function decompressed(body: Buffer, encoding: string | undefined, maximumBytes: number): Buffer {
  if (encoding === undefined || encoding.trim() === '' || encoding.toLowerCase() === 'identity') return body;
  const normalized = encoding.toLowerCase().trim();
  try {
    const expanded =
      normalized === 'gzip'
        ? gunzipSync(body, { maxOutputLength: maximumBytes })
        : normalized === 'br'
          ? brotliDecompressSync(body, { maxOutputLength: maximumBytes })
          : null;
    if (expanded !== null) {
      if (expanded.length > body.length * 20) throw new Error('DECOMPRESSION_RATIO_EXCEEDED');
      return expanded;
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'DECOMPRESSION_RATIO_EXCEEDED') throw error;
    throw new Error('DECOMPRESSION_LIMIT_EXCEEDED');
  }
  throw new Error('CONTENT_ENCODING_REJECTED');
}

function literalAt(path: readonly string[], literal: readonly string[], start: number): boolean {
  if (start < 0 || start + literal.length > path.length) return false;
  return literal.every((character, offset) => path[start + offset] === character);
}

function findRobotsLiteral(path: readonly string[], literal: readonly string[], start: number, lastStart: number): number {
  const prefix = new Uint32Array(literal.length);
  for (let index = 1, matched = 0; index < literal.length; index += 1) {
    while (matched > 0 && literal[index] !== literal[matched]) matched = prefix[matched - 1]!;
    if (literal[index] === literal[matched]) matched += 1;
    prefix[index] = matched;
  }
  const end = Math.min(path.length, lastStart + literal.length);
  for (let index = start, matched = 0; index < end; index += 1) {
    while (matched > 0 && path[index] !== literal[matched]) matched = prefix[matched - 1]!;
    if (path[index] === literal[matched]) matched += 1;
    if (matched === literal.length) return index - literal.length + 1;
  }
  return -1;
}

function matchesRobotsRule(rule: string, path: readonly string[], nextLineTerminator: Uint32Array): boolean {
  const anchored = rule.endsWith('$');
  const literals = (anchored ? rule.slice(0, -1) : rule).split('*').map((part) => Array.from(part));
  const first = literals[0]!;
  if (!literalAt(path, first, 0)) return false;
  let cursor = first.length;
  if (literals.length === 1) return !anchored || cursor === path.length;
  for (let index = 1; index < literals.length; index += 1) {
    const literal = literals[index]!;
    if (anchored && index === literals.length - 1) {
      const start = path.length - literal.length;
      return start >= cursor && start <= nextLineTerminator[cursor]! && literalAt(path, literal, start);
    }
    if (literal.length === 0) continue;
    // A star cannot cross a line terminator; the following literal can contain one.
    const start = findRobotsLiteral(path, literal, cursor, nextLineTerminator[cursor]!);
    if (start < 0) return false;
    cursor = start + literal.length;
  }
  return true;
}

function robotsAllows(body: Buffer, path: string): boolean {
  if (!isUtf8(body)) return false;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(path);
  } catch {
    return false;
  }
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let agents: string[] = [];
  let rules: { allow: boolean; path: string }[] = [];
  for (const raw of body
    .toString('utf8')
    .replace(/^\uFEFF/u, '')
    .split(/\r?\n/u)) {
    const line = raw.split('#', 1)[0]!.trim();
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (name === 'user-agent') {
      if (rules.length > 0) {
        groups.push({ agents, rules });
        agents = [];
        rules = [];
      }
      agents.push(value.toLowerCase());
    } else if ((name === 'allow' || name === 'disallow') && agents.length > 0 && value !== '') {
      if (!value.startsWith('/')) return false;
      try {
        rules.push({ allow: name === 'allow', path: decodeURIComponent(value) });
      } catch {
        return false;
      }
    }
  }
  if (agents.length > 0) groups.push({ agents, rules });
  if (body.length > 0 && groups.length === 0) return false;
  const exact = groups.filter((group) => group.agents.includes('sapilume-evidencefetcher'));
  const selected = exact.length > 0 ? exact : groups.filter((group) => group.agents.includes('*'));
  const characters = Array.from(decodedPath);
  const nextLineTerminator = new Uint32Array(characters.length + 1);
  let next = characters.length;
  nextLineTerminator[next] = next;
  for (let index = characters.length - 1; index >= 0; index -= 1) {
    if (characters[index] === '\n' || characters[index] === '\r' || characters[index] === '\u2028' || characters[index] === '\u2029') next = index;
    nextLineTerminator[index] = next;
  }
  let bestPriority = -1;
  let allowed = true;
  // Each segment advances cursor or ends the rule: O(P + L), without revisiting suffixes.
  for (const group of selected) {
    for (const rule of group.rules) {
      if (!matchesRobotsRule(rule.path, characters, nextLineTerminator)) continue;
      const priority = rule.path.replaceAll('*', '').length;
      if (priority > bestPriority || (priority === bestPriority && rule.allow)) {
        bestPriority = priority;
        allowed = rule.allow;
      }
    }
  }
  return allowed;
}

function declaredCc0(headers: Readonly<Record<string, string>>, body: Buffer, type: string): boolean {
  const cc0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
  if ((headers.link ?? '').split(',').some((link) => link.includes(`<${cc0}>`) && /;\s*rel="?license"?(?:\s*;|\s*$)/iu.test(link))) return true;
  if (type !== 'text/html') return false;
  const html = body.toString('utf8');
  return /<link\b(?=[^>]*\brel=["']license["'])(?=[^>]*\bhref=["']https:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/["'])[^>]*>/iu.test(html);
}

function hasReadableMimeSignature(type: 'text/html' | 'text/plain' | 'application/pdf', bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  if (type === 'application/pdf') return bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  if (!isUtf8(bytes) || bytes.includes(0)) return false;
  if (type === 'text/html') {
    const prefix = bytes.subarray(0, Math.min(bytes.length, 1_024)).toString('utf8').trimStart().toLowerCase();
    return prefix.startsWith('<!doctype html') || prefix.startsWith('<html') || prefix.includes('<body') || prefix.includes('<article');
  }
  return true;
}

/** Redirect-bounded public fetch. It has no credential parameter by construction. */
export class GuardedPublicWebFetchAdapter {
  constructor(
    private readonly transport: PublicWebTransport,
    private readonly officeParser: OfficeParsePort | null,
  ) {}

  async fetch(input: {
    readonly url: string;
    readonly policy: PublicWebPolicy;
    readonly allowedMediaTypes: readonly string[];
    readonly maximumBytes: number;
    readonly maximumRedirects: number;
    readonly signal: AbortSignal;
  }): Promise<GuardedFetchOutcome> {
    let sendFact: PublicWebSendFact = 'NOT_SENT';
    let current: URL;
    try {
      current = new URL(input.url);
    } catch {
      return { outcome: 'REJECTED', code: 'URL_INVALID', sendFact, transportFailure: null };
    }
    const initialOrigin = current.origin;
    let robots: PublicWebTransportResponse;
    try {
      const result = await this.transport
        .request({
          url: `${initialOrigin}/robots.txt`,
          method: 'GET',
          headers: { accept: 'text/plain', 'user-agent': 'Sapilume-EvidenceFetcher/1' },
          body: null,
          maximumResponseBytes: 16 * 1024,
          timeoutMs: 15_000,
          policy: input.policy,
          signal: input.signal,
        })
        .catch((error: unknown) => ({ outcome: 'FAILED', sendFact: 'UNKNOWN', error }) as const);
      if (result.outcome === 'FAILED') {
        sendFact = result.sendFact;
        throw result.error;
      }
      sendFact = 'RESPONSE_RECEIVED';
      robots = result.response;
    } catch (error) {
      if (error instanceof PublicWebPolicyError && /^(?:PUBLIC_WEB_PROXY_|PUBLIC_WEB_DOH_)/u.test(error.code))
        return { outcome: 'FAILED', code: error.code, sendFact, transportFailure: { error } };
      return { outcome: 'REJECTED', code: 'ROBOTS_UNVERIFIED', sendFact, transportFailure: { error } };
    }
    if (robots.statusCode !== 404 && robots.statusCode !== 410 && (robots.statusCode !== 200 || mediaType(robots.headers['content-type']) !== 'text/plain'))
      return { outcome: 'REJECTED', code: 'ROBOTS_DENIED', sendFact, transportFailure: null };
    for (let redirectCount = 0; redirectCount <= input.maximumRedirects; redirectCount += 1) {
      if (robots.statusCode === 200 && !robotsAllows(robots.body, current.pathname + current.search))
        return { outcome: 'REJECTED', code: 'ROBOTS_DENIED', sendFact, transportFailure: null };
      let response: PublicWebTransportResponse;
      try {
        const result = await this.transport.request({
          url: current.href,
          method: 'GET',
          headers: {
            accept: 'text/html, text/plain, application/pdf',
            'accept-encoding': 'gzip, br',
            'user-agent': 'Sapilume-EvidenceFetcher/1',
          },
          body: null,
          maximumResponseBytes: input.maximumBytes,
          timeoutMs: 15_000,
          policy: input.policy,
          signal: input.signal,
        });
        // robots has already returned a response; later failures cannot erase that fact.
        if (result.outcome === 'FAILED') throw result.error;
        response = result.response;
      } catch (error) {
        return { outcome: 'FAILED', code: error instanceof Error ? error.message : 'FETCH_FAILED', sendFact, transportFailure: { error } };
      }
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        if (location === undefined) return { outcome: 'REJECTED', code: 'REDIRECT_LOCATION_MISSING', sendFact, transportFailure: null };
        if (redirectCount === input.maximumRedirects) return { outcome: 'REJECTED', code: 'REDIRECT_LIMIT', sendFact, transportFailure: null };
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { outcome: 'REJECTED', code: 'REDIRECT_LOCATION_INVALID', sendFact, transportFailure: null };
        }
        if (next.origin !== initialOrigin) return { outcome: 'REJECTED', code: 'CROSS_ORIGIN_REDIRECT', sendFact, transportFailure: null };
        current = next;
        continue;
      }
      if (response.statusCode !== 200) return { outcome: 'FAILED', code: `HTTP_${response.statusCode}`, sendFact, transportFailure: null };
      if (/\b(?:noarchive|nosnippet|noindex)\b/iu.test(response.headers['x-robots-tag'] ?? ''))
        return { outcome: 'REJECTED', code: 'RETENTION_PROHIBITED', sendFact, transportFailure: null };
      if (/\battachment\b/iu.test(response.headers['content-disposition'] ?? ''))
        return { outcome: 'REJECTED', code: 'ATTACHMENT_REJECTED', sendFact, transportFailure: null };
      const type = mediaType(response.headers['content-type']);
      if (type === null || !input.allowedMediaTypes.includes(type))
        return { outcome: 'REJECTED', code: 'MEDIA_TYPE_REJECTED', sendFact, transportFailure: null };
      const charset = /(?:^|;)\s*charset\s*=\s*"?([^;"\s]+)/iu.exec(response.headers['content-type'] ?? '')?.[1]?.toLowerCase();
      if (type !== 'application/pdf' && charset !== undefined && charset !== 'utf-8' && charset !== 'utf8')
        return { outcome: 'REJECTED', code: 'CHARSET_UNSUPPORTED', sendFact, transportFailure: null };
      let originalBytes: Buffer;
      try {
        originalBytes = decompressed(response.body, response.headers['content-encoding'], input.maximumBytes);
      } catch (error) {
        return { outcome: 'REJECTED', code: error instanceof Error ? error.message : 'DECOMPRESSION_REJECTED', sendFact, transportFailure: null };
      }
      if (originalBytes.length > input.maximumBytes) return { outcome: 'REJECTED', code: 'DECOMPRESSED_BODY_TOO_LARGE', sendFact, transportFailure: null };
      if (!hasReadableMimeSignature(type, originalBytes)) return { outcome: 'REJECTED', code: 'MIME_SIGNATURE_REJECTED', sendFact, transportFailure: null };
      if (
        type === 'text/html' &&
        /<meta\b(?=[^>]*\bname=["'](?:robots|googlebot)["'])(?=[^>]*\bcontent=["'][^"']*\b(?:noarchive|nosnippet|noindex)\b)[^>]*>/iu.test(
          originalBytes.toString('utf8'),
        )
      )
        return { outcome: 'REJECTED', code: 'RETENTION_PROHIBITED', sendFact, transportFailure: null };
      if (!declaredCc0(response.headers, originalBytes, type)) return { outcome: 'REJECTED', code: 'LICENSE_UNVERIFIED', sendFact, transportFailure: null };
      try {
        const parser = SourceParserRegistry.resolve(parserInput(type));
        const parsed = await parser.parse(originalBytes, this.officeParser);
        if (parsed.canonicalBytes.length === 0 || parsed.canonicalBytes.length > input.maximumBytes)
          return { outcome: 'REJECTED', code: 'CANONICAL_BODY_TOO_LARGE', sendFact, transportFailure: null };
        return {
          outcome: 'READABLE',
          sendFact: 'RESPONSE_RECEIVED',
          finalUrl: current.href,
          mediaType: type,
          parserId: parser.id,
          parserVersion: parser.version,
          licensingClass: 'DECLARED_CC0',
          originalBytes,
          canonicalBytes: parsed.canonicalBytes,
          warnings: parsed.warnings,
          redirectCount,
        };
      } catch (error) {
        return { outcome: 'REJECTED', code: error instanceof Error ? error.message : 'PARSE_REJECTED', sendFact, transportFailure: null };
      }
    }
    return { outcome: 'REJECTED', code: 'REDIRECT_LIMIT', sendFact, transportFailure: null };
  }
}
