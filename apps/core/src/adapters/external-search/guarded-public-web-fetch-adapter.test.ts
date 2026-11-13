import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { OfficeParsePort } from '../../modules/source-evidence/source-parsers.js';
import { GuardedPublicWebFetchAdapter } from './guarded-public-web-fetch-adapter.js';
import { PublicWebPolicyError } from './public-web-policy.js';
import type { PublicWebTransport } from './public-web-transport.js';

const policy = { allowedPorts: [443], hostAllowlist: [] } as const;
const cc0 = '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"';

function withRobots(request: PublicWebTransport['request']): PublicWebTransport {
  return {
    request: (input) =>
      input.url.endsWith('/robots.txt')
        ? Promise.resolve({ outcome: 'RESPONSE', response: { statusCode: 404, headers: {}, body: Buffer.alloc(0), url: input.url, peerAddress: '1.1.1.1' } })
        : request(input),
  };
}

describe('GuardedPublicWebFetchAdapter', () => {
  it.each(['PUBLIC_WEB_PROXY_UNAVAILABLE', 'PUBLIC_WEB_DOH_REJECTED'])('preserves %s during robots verification', async (code) => {
    const request = vi.fn<PublicWebTransport['request']>().mockRejectedValue(new PublicWebPolicyError(code));
    await expect(
      new GuardedPublicWebFetchAdapter({ request }, null).fetch({
        url: 'https://example.com/report.txt',
        policy,
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 1024,
        maximumRedirects: 0,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'FAILED', code, sendFact: 'UNKNOWN', transportFailure: { error: expect.objectContaining({ code }) } });
    expect(request).toHaveBeenCalledOnce();
  });

  it('never sends provider credentials, browser cookies, or ambient proxy headers', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', link: cc0 },
        body: Buffer.from('Readable public evidence.'),
        url: 'https://example.com/report.txt',
        peerAddress: '1.1.1.1',
      },
    });
    const adapter = new GuardedPublicWebFetchAdapter(withRobots(request), null);
    const result = await adapter.fetch({
      url: 'https://example.com/report.txt',
      policy,
      allowedMediaTypes: ['text/plain'],
      maximumBytes: 1024,
      maximumRedirects: 2,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ outcome: 'READABLE', mediaType: 'text/plain' });
    expect(result.outcome === 'READABLE' ? result.canonicalBytes.toString('utf8') : '').toBe('Readable public evidence.');
    expect(request.mock.calls[0]![0].headers).toEqual({
      accept: 'text/html, text/plain, application/pdf',
      'accept-encoding': 'gzip, br',
      'user-agent': 'Sapilume-EvidenceFetcher/1',
    });
  });

  it('revalidates same-origin redirects and rejects cross-origin redirects', async () => {
    const request = vi
      .fn<PublicWebTransport['request']>()
      .mockResolvedValueOnce({
        outcome: 'RESPONSE',
        response: {
          statusCode: 302,
          headers: { location: '/final' },
          body: Buffer.alloc(0),
          url: 'https://example.com/start',
          peerAddress: '1.1.1.1',
        },
      })
      .mockResolvedValueOnce({
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: { 'content-type': 'text/plain', link: cc0 },
          body: Buffer.from('Final evidence'),
          url: 'https://example.com/final',
          peerAddress: '1.1.1.1',
        },
      });
    const adapter = new GuardedPublicWebFetchAdapter(withRobots(request), null);
    await expect(
      adapter.fetch({
        url: 'https://example.com/start',
        policy,
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ outcome: 'READABLE', finalUrl: 'https://example.com/final' });

    request.mockReset().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 302,
        headers: { location: 'https://other.example/final' },
        body: Buffer.alloc(0),
        url: 'https://example.com/start',
        peerAddress: '1.1.1.1',
      },
    });
    await expect(
      adapter.fetch({
        url: 'https://example.com/start',
        policy,
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'REJECTED', code: 'CROSS_ORIGIN_REDIRECT', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
  });

  it('uses the existing Office parser port for HTML and rejects decompression expansion', async () => {
    const office: OfficeParsePort = {
      parse: vi.fn().mockResolvedValue({ canonicalBytes: Buffer.from('Article text'), warnings: [], nativeLocators: [] }),
    };
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/html', 'content-encoding': 'gzip', link: cc0 },
        body: gzipSync(Buffer.from('<html><body>Article text</body></html>')),
        url: 'https://example.com/article',
        peerAddress: '1.1.1.1',
      },
    });
    const adapter = new GuardedPublicWebFetchAdapter(withRobots(request), office);
    await expect(
      adapter.fetch({
        url: 'https://example.com/article',
        policy,
        allowedMediaTypes: ['text/html'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ outcome: 'READABLE', parserId: 'html' });
    expect(office.parse).toHaveBeenCalledWith('html', Buffer.from('<html><body>Article text</body></html>'));

    request.mockResolvedValueOnce({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        body: gzipSync(Buffer.alloc(4096, 97)),
        url: 'https://example.com/bomb.txt',
        peerAddress: '1.1.1.1',
      },
    });
    await expect(
      adapter.fetch({
        url: 'https://example.com/bomb.txt',
        policy,
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'REJECTED', code: 'DECOMPRESSION_LIMIT_EXCEEDED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
  });

  it('rejects non-readable and retention-prohibited responses instead of creating evidence', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/html', 'x-robots-tag': 'noarchive' },
        body: Buffer.from('<html><body>Restricted text</body></html>'),
        url: 'https://example.com/restricted',
        peerAddress: '1.1.1.1',
      },
    });
    const adapter = new GuardedPublicWebFetchAdapter(withRobots(request), { parse: vi.fn() });
    await expect(
      adapter.fetch({
        url: 'https://example.com/restricted',
        policy,
        allowedMediaTypes: ['text/html'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'REJECTED', code: 'RETENTION_PROHIBITED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
  });

  it('rejects unlicensed content, unsupported charset, attachments and a disallowing robots policy', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
        body: Buffer.from('Readable but not licensed.'),
        url: 'https://example.com/private',
        peerAddress: '1.1.1.1',
      },
    });
    const fetch = (transport: PublicWebTransport) =>
      new GuardedPublicWebFetchAdapter(transport, null).fetch({
        url: 'https://example.com/private',
        policy,
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      });
    await expect(fetch(withRobots(request))).resolves.toEqual({
      outcome: 'REJECTED',
      code: 'LICENSE_UNVERIFIED',
      sendFact: 'RESPONSE_RECEIVED',
      transportFailure: null,
    });
    request.mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/plain; charset=iso-8859-1', link: cc0 },
        body: Buffer.from('Latin text'),
        url: 'https://example.com/private',
        peerAddress: '1.1.1.1',
      },
    });
    await expect(fetch(withRobots(request))).resolves.toEqual({
      outcome: 'REJECTED',
      code: 'CHARSET_UNSUPPORTED',
      sendFact: 'RESPONSE_RECEIVED',
      transportFailure: null,
    });
    request.mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/plain', 'content-disposition': 'attachment', link: cc0 },
        body: Buffer.from('Attached text'),
        url: 'https://example.com/private',
        peerAddress: '1.1.1.1',
      },
    });
    await expect(fetch(withRobots(request))).resolves.toEqual({
      outcome: 'REJECTED',
      code: 'ATTACHMENT_REJECTED',
      sendFact: 'RESPONSE_RECEIVED',
      transportFailure: null,
    });
    const denied: PublicWebTransport = {
      request: async (input) =>
        input.url.endsWith('/robots.txt')
          ? {
              outcome: 'RESPONSE',
              response: {
                statusCode: 200,
                headers: { 'content-type': 'text/plain' },
                body: Buffer.from('User-agent: *\nDisallow: /private'),
                url: input.url,
                peerAddress: '1.1.1.1',
              },
            }
          : request(input),
    };
    await expect(fetch(denied)).resolves.toEqual({ outcome: 'REJECTED', code: 'ROBOTS_DENIED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
    expect(request).toHaveBeenCalledTimes(3);
    for (const contentType of ['text/html', 'text/plain']) {
      const malformed: PublicWebTransport = {
        request: async (input) => ({
          outcome: 'RESPONSE',
          response: {
            statusCode: 200,
            headers: { 'content-type': contentType },
            body: Buffer.from('<html>not a robots policy</html>'),
            url: input.url,
            peerAddress: '1.1.1.1',
          },
        }),
      };
      await expect(fetch(malformed)).resolves.toEqual({ outcome: 'REJECTED', code: 'ROBOTS_DENIED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
    }
  });

  it('checks each redirected path against robots and rejects declared CC0 pages that prohibit retention', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockImplementation(async (input) => {
      if (input.url.endsWith('/robots.txt'))
        return {
          outcome: 'RESPONSE',
          response: {
            statusCode: 200,
            headers: { 'content-type': 'text/plain' },
            body: Buffer.from('User-agent: *\nDisallow: /private\nUser-agent: Sapilume-EvidenceFetcher\nAllow: /public\nDisallow: /private'),
            url: input.url,
            peerAddress: '1.1.1.1',
          },
        };
      return {
        outcome: 'RESPONSE',
        response: {
          statusCode: 302,
          headers: { location: '/private' },
          body: Buffer.alloc(0),
          url: input.url,
          peerAddress: '1.1.1.1',
        },
      };
    });
    const adapter = new GuardedPublicWebFetchAdapter({ request }, null);
    await expect(
      adapter.fetch({
        url: 'https://example.com/public',
        policy,
        allowedMediaTypes: ['text/html'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'REJECTED', code: 'ROBOTS_DENIED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
    expect(request).toHaveBeenCalledTimes(2);

    const restricted = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/html', link: cc0 },
        body: Buffer.from('<html><head><meta content="noarchive" name="robots"></head><body>Evidence</body></html>'),
        url: 'https://example.com/public',
        peerAddress: '1.1.1.1',
      },
    });
    await expect(
      new GuardedPublicWebFetchAdapter(withRobots(restricted), null).fetch({
        url: 'https://example.com/public',
        policy,
        allowedMediaTypes: ['text/html'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'REJECTED', code: 'RETENTION_PROHIBITED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
  });

  it('rejects a compressed response that expands beyond the ratio cap even when under the byte cap', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip', link: cc0 },
        body: gzipSync(Buffer.alloc(2_048, 97)),
        url: 'https://example.com/public',
        peerAddress: '1.1.1.1',
      },
    });
    await expect(
      new GuardedPublicWebFetchAdapter(withRobots(request), null).fetch({
        url: 'https://example.com/public',
        policy,
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 4_096,
        maximumRedirects: 0,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ outcome: 'REJECTED', code: 'DECOMPRESSION_RATIO_EXCEEDED', sendFact: 'RESPONSE_RECEIVED', transportFailure: null });
  });
});
