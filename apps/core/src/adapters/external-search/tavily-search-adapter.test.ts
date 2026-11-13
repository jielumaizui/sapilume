import { describe, expect, it, vi } from 'vitest';
import type { PublicWebTransport } from './public-web-transport.js';
import { TavilySearchAdapter } from './tavily-search-adapter.js';

describe('TavilySearchAdapter', () => {
  it('reads the narrower key/account allowance without inferring a reset', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ key: { usage: 120, limit: 1_000 }, account: { current_plan: 'Researcher', plan_usage: 500, plan_limit: 1_000 } })),
        url: 'https://api.tavily.com/usage',
        peerAddress: '1.1.1.1',
      },
    });
    const adapter = new TavilySearchAdapter({ request });
    await expect(adapter.remainingPlanCredits('tvly-test-secret', new AbortController().signal)).resolves.toEqual({
      remainingCredits: 500,
      currentPlan: 'researcher',
    });
    expect(request.mock.calls[0]![0]).toMatchObject({
      method: 'GET',
      url: 'https://api.tavily.com/usage',
      headers: { authorization: 'Bearer tvly-test-secret' },
      body: null,
    });
  });

  it('uses the account allowance when Tavily reports no key-specific limit', async () => {
    const adapter = new TavilySearchAdapter({
      request: vi.fn().mockResolvedValue({
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ key: { usage: 20, limit: null }, account: { current_plan: 'Researcher', plan_usage: 20, plan_limit: 1_000 } })),
          url: 'https://api.tavily.com/usage',
          peerAddress: '1.1.1.1',
        },
      }),
    });
    await expect(adapter.remainingPlanCredits('secret', new AbortController().signal)).resolves.toEqual({
      remainingCredits: 980,
      currentPlan: 'researcher',
    });
  });

  it('rejects a plan with unverified billing semantics before allowance approval', async () => {
    const adapter = new TavilySearchAdapter({
      request: vi.fn().mockResolvedValue({
        outcome: 'RESPONSE',
        response: {
          statusCode: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              key: { usage: 0, limit: 1_000 },
              account: { current_plan: 'Enterprise', plan_usage: 0, plan_limit: 1_000 },
            }),
          ),
          url: 'https://api.tavily.com/usage',
          peerAddress: '1.1.1.1',
        },
      }),
    });
    await expect(adapter.remainingPlanCredits('secret', new AbortController().signal)).rejects.toThrow('TAVILY_PLAN_COST_UNVERIFIED');
  });

  it('rejects malformed usage and authorization failures without revealing the key', async () => {
    const response = { headers: {}, url: 'https://api.tavily.com/usage', peerAddress: '1.1.1.1' };
    const invalid = new TavilySearchAdapter({
      request: vi.fn().mockResolvedValue({ outcome: 'RESPONSE', response: { ...response, statusCode: 200, body: Buffer.from('{}') } }),
    });
    const denied = new TavilySearchAdapter({
      request: vi.fn().mockResolvedValue({ outcome: 'RESPONSE', response: { ...response, statusCode: 401, body: Buffer.from('denied') } }),
    });
    await expect(invalid.remainingPlanCredits('tvly-test-secret', new AbortController().signal)).rejects.toThrow('TAVILY_USAGE_INVALID');
    await expect(denied.remainingPlanCredits('tvly-test-secret', new AbortController().signal)).rejects.toThrow('TAVILY_USAGE_UNAVAILABLE');
  });

  it('sends only the frozen basic search contract and returns metadata-only results', async () => {
    const request = vi.fn<PublicWebTransport['request']>().mockResolvedValue({
      outcome: 'RESPONSE',
      response: {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            request_id: 'provider-request',
            results: [
              { title: 'Primary source', url: 'https://example.com/report', content: 'Provider snippet only', score: 0.9, published_date: '2026-09-01' },
            ],
          }),
        ),
        url: 'https://api.tavily.com/search',
        peerAddress: '1.1.1.1',
      },
    });
    const adapter = new TavilySearchAdapter({ request });
    const response = await adapter.search({
      query: 'What public evidence supports this requirement?',
      maxResults: 5,
      credential: 'tvly-secret-value',
      signal: new AbortController().signal,
    });

    expect(request).toHaveBeenCalledTimes(1);
    const sent = request.mock.calls[0]![0];
    expect(sent.url).toBe('https://api.tavily.com/search');
    expect(sent.headers).toEqual({
      accept: 'application/json',
      authorization: 'Bearer tvly-secret-value',
      'content-type': 'application/json',
    });
    expect(JSON.parse(sent.body!.toString('utf8'))).toEqual({
      include_answer: false,
      include_images: false,
      include_raw_content: false,
      max_results: 5,
      query: 'What public evidence supports this requirement?',
      search_depth: 'basic',
      topic: 'general',
    });
    expect(response).toMatchObject({
      outcome: 'SUCCEEDED',
      results: [{ title: 'Primary source', url: 'https://example.com/report', snippet: 'Provider snippet only' }],
    });
    expect(JSON.stringify(response)).not.toContain('tvly-secret-value');
  });

  it.each([
    [401, 'AUTH_REQUIRED'],
    [403, 'AUTH_REQUIRED'],
    [429, 'RATE_LIMITED'],
    [432, 'QUOTA_POOL_EXHAUSTED'],
    [433, 'BILLING_LIMIT_REACHED'],
    [500, 'RETRYABLE_PROVIDER_FAILURE'],
  ] as const)('classifies HTTP %s without rotating a credential', async (statusCode, code) => {
    const adapter = new TavilySearchAdapter({
      request: vi.fn().mockResolvedValue({
        outcome: 'RESPONSE',
        response: {
          statusCode,
          headers: statusCode === 429 ? { 'retry-after': '60' } : {},
          body: Buffer.from(JSON.stringify({ detail: 'failed' })),
          url: 'https://api.tavily.com/search',
          peerAddress: '1.1.1.1',
        },
      }),
    });
    await expect(
      adapter.search({
        query: 'A sufficiently long public query',
        maxResults: 5,
        credential: 'secret',
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ outcome: 'FAILED', code });
  });

  it('does not trust a fabricated response-body code as quota exhaustion', async () => {
    const adapter = new TavilySearchAdapter({
      request: vi.fn().mockResolvedValue({
        outcome: 'RESPONSE',
        response: {
          statusCode: 400,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ error: { code: 'USAGE_LIMIT_EXCEEDED' } })),
          url: 'https://api.tavily.com/search',
          peerAddress: '1.1.1.1',
        },
      }),
    });
    await expect(
      adapter.search({
        query: 'A sufficiently long public query',
        maxResults: 5,
        credential: 'secret',
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ outcome: 'FAILED', code: 'PROVIDER_RESPONSE_INVALID' });
  });
});
