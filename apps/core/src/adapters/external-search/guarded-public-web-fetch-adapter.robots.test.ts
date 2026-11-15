import { fork } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { GuardedPublicWebFetchAdapter } from './guarded-public-web-fetch-adapter.js';
import type { PublicWebTransport } from './public-web-transport.js';

const policy = { allowedPorts: [443], hostAllowlist: [] } as const;
const cc0 = '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"';
const encodePath = (path: string) => `/${encodeURIComponent(path.slice(1))}`;

async function fetchWithRobots(body: string | Buffer, path: string) {
  const requests: string[] = [];
  const transport: PublicWebTransport = {
    async request(input) {
      requests.push(input.url);
      const robots = input.url.endsWith('/robots.txt');
      return {
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: { 'content-type': 'text/plain', ...(robots ? {} : { link: cc0 }) },
          body: robots ? Buffer.from(body) : Buffer.from('Readable public evidence.'),
          url: input.url,
          peerAddress: '8.8.8.8',
        },
      };
    },
  };
  const outcome = await new GuardedPublicWebFetchAdapter(transport, null).fetch({
    url: `https://evidence.example${path}`,
    policy,
    allowedMediaTypes: ['text/plain'],
    maximumBytes: 1024,
    maximumRedirects: 2,
    signal: new AbortController().signal,
  });
  return { outcome, requests };
}

const cases: readonly [string, string | Buffer, string, boolean][] = [
  ['empty body', '', '/public', true],
  ['empty rules', 'User-agent: *\nDisallow:\nAllow:', '/public', true],
  ['unknown policy', '# no groups', '/public', false],
  ['BOM and CRLF', '\uFEFFUser-agent: *\r\nDisallow: /private', '/private', false],
  ['invalid UTF8', Buffer.from([0xff]), '/public', false],
  ['invalid path percent', 'User-agent: *\nDisallow: /private', '/%ff', false],
  ['invalid rule percent', 'User-agent: *\nDisallow: /%ff', '/public', false],
  ['non-slash rule', 'User-agent: *\nDisallow: private', '/public', false],
  ['encoded leading slash rejected', 'User-agent: *\nDisallow: %2Fprivate', '/public', false],
  ['irrelevant invalid rule still rejected', 'User-agent: Other\nDisallow: relative', '/public', false],
  ['exact group wins', 'User-agent: *\nDisallow: /\nUser-agent: SAPILUME-EVIDENCEFETCHER\nAllow: /public', '/public', true],
  ['star fallback', 'User-agent: Other\nAllow: /\nUser-agent: *\nDisallow: /', '/public', false],
  ['unselected group', 'User-agent: Other\nDisallow: /', '/public', true],
  ['all exact groups', 'User-agent: Sapilume-EvidenceFetcher\nDisallow: /\nUser-agent: Sapilume-EvidenceFetcher\nAllow: /public', '/public', true],
  ['longest deny', 'User-agent: *\nAllow: /\nDisallow: /private', '/private/a', false],
  ['allow tie', 'User-agent: *\nDisallow: /public\nAllow: /public', '/public/a', true],
  ['allow tie reverse', 'User-agent: *\nAllow: /public\nDisallow: /public', '/public/a', true],
  ['anchor adds priority', 'User-agent: *\nAllow: /a\nDisallow: /a$', '/a', false],
  ['UTF16 priority', 'User-agent: *\nDisallow: /%F0%9F%98%80*\nAllow: /*x', '/%F0%9F%98%80x', false],
  ['query and percent decode', 'User-agent: *\nDisallow: /a?x=%E4%B8%AD$', '/a?x=%E4%B8%AD', false],
  ['query end mismatch', 'User-agent: *\nDisallow: /a?x=%E4%B8%AD$', '/a?x=%E4%B8%AD&y=1', true],
  ['regexp punctuation literal', 'User-agent: *\nDisallow: /[a].+?^{}()|%5C$', encodePath('/[a].+?^{}()|\\'), false],
  ['internal dollar literal', 'User-agent: *\nDisallow: /a$b$', encodePath('/a$b'), false],
  ['literal then more path', 'User-agent: *\nDisallow: /public', '/public/more', false],
  ['exact end required', 'User-agent: *\nDisallow: /public$', '/public/more', true],
  ['trailing star permits unconsumed newline', 'User-agent: *\nDisallow: /a*', '/a%0Ab', false],
  ['anchored trailing star cannot cross newline', 'User-agent: *\nDisallow: /a*$', '/a%0Ab', true],
  ['empty consecutive stars', 'User-agent: *\nDisallow: /**a***b**$', '/ab', false],
  ['empty anchored last segment', 'User-agent: *\nDisallow: /a**$', '/abc', false],
];

describe('production robots rule matching', () => {
  it.each(cases)('%s', async (_name, body, path, allowed) => {
    const { outcome, requests } = await fetchWithRobots(body, path);
    expect(outcome).toMatchObject(allowed ? { outcome: 'READABLE' } : { outcome: 'REJECTED', code: 'ROBOTS_DENIED' });
    expect(requests).toHaveLength(allowed ? 2 : 1);
  });

  it.each(['\n', '\r', '\u2028', '\u2029'])('preserves star and literal semantics around %j', async (line) => {
    for (const [rule, path, allowed] of [
      ['/a*b$', `/a${line}b`, true],
      [`/a*${line}b$`, `/axy${line}b`, false],
      [`/a*${line}*b$`, `/axy${line}zb`, false],
      [`/a*${line}*b$`, `/axy${line}z${line}b`, true],
      ['/a$', `/a${line}`, true],
    ] as const) {
      const { outcome } = await fetchWithRobots(`User-agent: *\nDisallow: ${encodePath(rule)}`, encodePath(path));
      expect(outcome.outcome, JSON.stringify({ rule, path })).toBe(allowed ? 'READABLE' : 'REJECTED');
    }
  });

  it('matches the retired rule semantics on bounded fast inputs through the fetch consumer', async () => {
    const words = (alphabet: readonly string[], length: number) => {
      let layer = [''];
      const all = [...layer];
      for (let size = 0; size < length; size += 1) {
        layer = layer.flatMap((word) => alphabet.map((character) => word + character));
        all.push(...layer);
      }
      return all;
    };
    const rules = words(['a', 'b', '*', '😀', '\n', '$'], 3).flatMap((word) => [`/${word}`, `/${word}$`]);
    const paths = words(['a', 'b', '😀', '\n', '\r', '\u2028', '\u2029'], 2).map((word) => `/${word}`);
    let checked = 0;
    for (const rule of rules) {
      // Historical oracle is confined to short inputs; production never falls back to it.
      const expression = rule
        .replace(/\$$/u, '')
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
        .join('.*');
      const reference = new RegExp(`^${expression}${rule.endsWith('$') ? '$' : ''}`, 'u');
      for (const path of paths) {
        const { outcome } = await fetchWithRobots(`User-agent: *\nDisallow: ${encodePath(rule)}`, encodePath(path));
        expect(outcome.outcome, JSON.stringify({ rule, path })).toBe(reference.test(path) ? 'REJECTED' : 'READABLE');
        checked += 1;
      }
    }
    expect(checked).toBe(29_526);
  }, 20_000);
});

type ChildResult = { outcome: string; elapsedMs: number; requests: number; robotsBytes: number; pathCharacters: number };
function isolatedFetch(body: string, path: string, redirect: boolean): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('../../test-support/robots-matcher-child.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let result: ChildResult | undefined;
    let failure: Error | undefined;
    let stderr = '';
    const stop = (message: string) => {
      failure = new Error(message);
      child.kill('SIGKILL');
    };
    let deadline = setTimeout(() => stop('robots child startup exceeded 20s'), 20_000);
    child.stderr!.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    child.on('message', (message: { event: string; result?: ChildResult }) => {
      if (message.event === 'ready') {
        clearTimeout(deadline);
        deadline = setTimeout(() => stop('production robots matching exceeded original 1s deadline'), 1000);
        child.send({ body, path, redirect });
      } else if (message.event === 'done') result = message.result;
    });
    child.once('error', (error) => {
      failure = error;
      child.kill('SIGKILL');
    });
    child.once('close', (code, signal) => {
      clearTimeout(deadline);
      if (failure !== undefined) reject(failure);
      else if (code !== 0 || result === undefined) reject(new Error(`robots child ${code}/${signal}: ${stderr}`));
      else resolve(result);
    });
  });
}

const denseRule = 'Disallow: /a*b0\n';
const denseBody = 'User-agent: *\n' + denseRule.repeat(Math.floor((16 * 1024 - 14) / denseRule.length));
describe('compiled production matcher resource bounds', () => {
  it.each([
    ['original pathological case', `User-agent: *\nDisallow: /${'*a'.repeat(20)}b$\n`, `/${'a'.repeat(300)}`, false],
    ['many stars and long redirect', `User-agent: *\nDisallow: /${'a*'.repeat(4000)}b$`, `/${'a'.repeat(12_000)}`, true],
    ['long shared prefixes', `User-agent: *\nDisallow: /*${'a'.repeat(4000)}b*${'a'.repeat(4000)}c$`, `/${'a'.repeat(16_000)}x`, true],
    ['near-limit rule count and long redirect', denseBody, `/${'a'.repeat(16_000)}`, true],
  ] as const)(
    '%s',
    async (_name, body, path, redirect) => {
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(16 * 1024);
      const result = await isolatedFetch(body, path, redirect);
      expect(result.outcome).toBe('READABLE');
      expect(result.requests).toBe(redirect ? 3 : 2);
      expect(result.elapsedMs).toBeLessThan(1000);
      expect(result.robotsBytes).toBe(Buffer.byteLength(body));
      expect(result.pathCharacters).toBe(Array.from(path).length);
      console.info('ROBOTS_BOUND', JSON.stringify({ name: _name, ...result }));
    },
    25_000,
  );
});
