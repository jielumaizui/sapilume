import assert from 'node:assert/strict';
import { GuardedPublicWebFetchAdapter } from '../../dist/adapters/external-search/guarded-public-web-fetch-adapter.js';

process.once('message', async ({ body, path, redirect }) => {
  try {
    const robots = Buffer.from(body);
    assert(robots.length <= 16 * 1024);
    const destination = `https://evidence.example/${encodeURIComponent(path.slice(1))}`;
    let requests = 0;
    const adapter = new GuardedPublicWebFetchAdapter(
      {
        async request(input) {
          requests += 1;
          const response = input.url.endsWith('/robots.txt')
            ? { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: robots }
            : redirect && input.url.endsWith('/entry')
              ? { statusCode: 302, headers: { location: destination }, body: Buffer.alloc(0) }
              : {
                  statusCode: 200,
                  headers: { 'content-type': 'text/plain', link: '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"' },
                  body: Buffer.from('Readable public evidence.'),
                };
          return { outcome: 'RESPONSE', response: { ...response, url: input.url, peerAddress: '8.8.8.8' } };
        },
      },
      null,
    );
    const start = performance.now();
    const result = await adapter.fetch({
      url: redirect ? 'https://evidence.example/entry' : destination,
      policy: { allowedPorts: [443], hostAllowlist: [] },
      allowedMediaTypes: ['text/plain'],
      maximumBytes: 1024,
      maximumRedirects: 2,
      signal: new AbortController().signal,
    });
    process.send({
      event: 'done',
      result: {
        outcome: result.outcome,
        elapsedMs: performance.now() - start,
        requests,
        robotsBytes: robots.length,
        pathCharacters: Array.from(path).length,
      },
    });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    process.disconnect();
  }
});
process.send({ event: 'ready' });
