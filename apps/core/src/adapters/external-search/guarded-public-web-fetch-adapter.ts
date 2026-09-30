import { isUtf8 } from 'node:buffer';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { SourceParserId } from '../../modules/source-evidence/source-import-formats.js';
import type { OfficeParsePort, SourceParseWarning } from '../../modules/source-evidence/source-parsers.js';
import { SourceParserRegistry } from '../../modules/source-evidence/source-parsers.js';
import { PublicWebPolicyError } from './public-web-policy.js';
import { type PublicWebPolicy, type PublicWebTransport, type PublicWebTransportResponse } from './public-web-transport.js';

export type GuardedFetchOutcome =
  | {
      readonly outcome: 'READABLE';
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
  const matched = selected
    .flatMap((group) => group.rules)
    .filter((rule) => {
      const anchored = rule.path.endsWith('$');
      const expression = rule.path
        .replace(/\$$/u, '')
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
        .join('.*');
      return new RegExp(`^${expression}${anchored ? '$' : ''}`, 'u').test(decodedPath);
    });
  matched.sort((a, b) => b.path.replaceAll('*', '').length - a.path.replaceAll('*', '').length || Number(b.allow) - Number(a.allow));
  return matched[0]?.allow ?? true;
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
    let current: URL;
    try {
      current = new URL(input.url);
    } catch {
      return { outcome: 'REJECTED', code: 'URL_INVALID' };
    }
    const initialOrigin = current.origin;
    let robots: PublicWebTransportResponse;
    try {
      robots = await this.transport.request({
        url: `${initialOrigin}/robots.txt`,
        method: 'GET',
        headers: { accept: 'text/plain', 'user-agent': 'Sapilume-EvidenceFetcher/1' },
        body: null,
        maximumResponseBytes: 16 * 1024,
        timeoutMs: 15_000,
        policy: input.policy,
        signal: input.signal,
      });
    } catch (error) {
      if (error instanceof PublicWebPolicyError && /^(?:PUBLIC_WEB_PROXY_|PUBLIC_WEB_DOH_)/u.test(error.code)) return { outcome: 'FAILED', code: error.code };
      return { outcome: 'REJECTED', code: 'ROBOTS_UNVERIFIED' };
    }
    if (robots.statusCode !== 404 && robots.statusCode !== 410 && (robots.statusCode !== 200 || mediaType(robots.headers['content-type']) !== 'text/plain'))
      return { outcome: 'REJECTED', code: 'ROBOTS_DENIED' };
    for (let redirectCount = 0; redirectCount <= input.maximumRedirects; redirectCount += 1) {
      if (robots.statusCode === 200 && !robotsAllows(robots.body, current.pathname + current.search)) return { outcome: 'REJECTED', code: 'ROBOTS_DENIED' };
      let response: PublicWebTransportResponse;
      try {
        response = await this.transport.request({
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
      } catch (error) {
        return { outcome: 'FAILED', code: error instanceof Error ? error.message : 'FETCH_FAILED' };
      }
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        if (location === undefined) return { outcome: 'REJECTED', code: 'REDIRECT_LOCATION_MISSING' };
        if (redirectCount === input.maximumRedirects) return { outcome: 'REJECTED', code: 'REDIRECT_LIMIT' };
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { outcome: 'REJECTED', code: 'REDIRECT_LOCATION_INVALID' };
        }
        if (next.origin !== initialOrigin) return { outcome: 'REJECTED', code: 'CROSS_ORIGIN_REDIRECT' };
        current = next;
        continue;
      }
      if (response.statusCode !== 200) return { outcome: 'FAILED', code: `HTTP_${response.statusCode}` };
      if (/\b(?:noarchive|nosnippet|noindex)\b/iu.test(response.headers['x-robots-tag'] ?? '')) return { outcome: 'REJECTED', code: 'RETENTION_PROHIBITED' };
      if (/\battachment\b/iu.test(response.headers['content-disposition'] ?? '')) return { outcome: 'REJECTED', code: 'ATTACHMENT_REJECTED' };
      const type = mediaType(response.headers['content-type']);
      if (type === null || !input.allowedMediaTypes.includes(type)) return { outcome: 'REJECTED', code: 'MEDIA_TYPE_REJECTED' };
      const charset = /(?:^|;)\s*charset\s*=\s*"?([^;"\s]+)/iu.exec(response.headers['content-type'] ?? '')?.[1]?.toLowerCase();
      if (type !== 'application/pdf' && charset !== undefined && charset !== 'utf-8' && charset !== 'utf8')
        return { outcome: 'REJECTED', code: 'CHARSET_UNSUPPORTED' };
      let originalBytes: Buffer;
      try {
        originalBytes = decompressed(response.body, response.headers['content-encoding'], input.maximumBytes);
      } catch (error) {
        return { outcome: 'REJECTED', code: error instanceof Error ? error.message : 'DECOMPRESSION_REJECTED' };
      }
      if (originalBytes.length > input.maximumBytes) return { outcome: 'REJECTED', code: 'DECOMPRESSED_BODY_TOO_LARGE' };
      if (!hasReadableMimeSignature(type, originalBytes)) return { outcome: 'REJECTED', code: 'MIME_SIGNATURE_REJECTED' };
      if (
        type === 'text/html' &&
        /<meta\b(?=[^>]*\bname=["'](?:robots|googlebot)["'])(?=[^>]*\bcontent=["'][^"']*\b(?:noarchive|nosnippet|noindex)\b)[^>]*>/iu.test(
          originalBytes.toString('utf8'),
        )
      )
        return { outcome: 'REJECTED', code: 'RETENTION_PROHIBITED' };
      if (!declaredCc0(response.headers, originalBytes, type)) return { outcome: 'REJECTED', code: 'LICENSE_UNVERIFIED' };
      try {
        const parser = SourceParserRegistry.resolve(parserInput(type));
        const parsed = await parser.parse(originalBytes, this.officeParser);
        if (parsed.canonicalBytes.length === 0 || parsed.canonicalBytes.length > input.maximumBytes)
          return { outcome: 'REJECTED', code: 'CANONICAL_BODY_TOO_LARGE' };
        return {
          outcome: 'READABLE',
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
        return { outcome: 'REJECTED', code: error instanceof Error ? error.message : 'PARSE_REJECTED' };
      }
    }
    return { outcome: 'REJECTED', code: 'REDIRECT_LIMIT' };
  }
}
