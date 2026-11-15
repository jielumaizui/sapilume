import { z } from 'zod';
import { TAVILY_SEARCH_ENDPOINT } from '../../modules/user-control/external-search-profile-contract.js';
import type { PublicWebSendFact, PublicWebTransport } from './public-web-transport.js';

const TavilyResultSchema = z
  .object({
    title: z.string().max(2_048).default(''),
    url: z.string().min(1).max(4_096),
    content: z.string().max(8_192).default(''),
    score: z.number().finite().nullable().optional(),
    published_date: z.string().max(128).nullable().optional(),
  })
  .passthrough();

const TavilyResponseSchema = z
  .object({
    request_id: z.string().max(512).optional(),
    results: z.array(TavilyResultSchema).max(5),
  })
  .passthrough();

export interface TavilySearchResultMetadata {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly score: number | null;
  readonly publishedAtMs: number | null;
}

export type TavilySearchOutcome =
  | { readonly outcome: 'TRANSPORT_FAILED'; readonly sendFact: PublicWebSendFact; readonly error: unknown }
  | {
      readonly outcome: 'SUCCEEDED';
      readonly providerRequestId: string | null;
      readonly results: readonly TavilySearchResultMetadata[];
      readonly actualCredits: 1;
    }
  | {
      readonly outcome: 'FAILED';
      readonly code:
        | 'AUTH_REQUIRED'
        | 'RATE_LIMITED'
        | 'QUOTA_POOL_EXHAUSTED'
        | 'BILLING_LIMIT_REACHED'
        | 'RETRYABLE_PROVIDER_FAILURE'
        | 'PROVIDER_RESPONSE_INVALID';
      readonly retryAfterMs: number | null;
    };

const TavilyUsageSchema = z
  .object({
    key: z.object({ usage: z.number().int().nonnegative(), limit: z.number().int().nonnegative().nullable() }).passthrough(),
    account: z
      .object({
        current_plan: z.string().trim().min(1).max(128),
        plan_usage: z.number().int().nonnegative(),
        plan_limit: z.number().int().nonnegative(),
      })
      .passthrough(),
  })
  .passthrough();

const INCLUDED_PLANS = new Set(['researcher', 'project', 'bootstrap', 'startup', 'growth']);

function retryAfterMs(value: string | undefined): number | null {
  if (value === undefined) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, 86_400_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function publishedAtMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Exact TAVILY_SEARCH_V1 Basic metadata adapter; it never asks Tavily for generated answers or raw page content. */
export class TavilySearchAdapter {
  constructor(private readonly transport: PublicWebTransport) {}

  async remainingPlanCredits(credential: string, signal: AbortSignal): Promise<{ remainingCredits: number; currentPlan: string }> {
    const result = await this.transport.request({
      url: 'https://api.tavily.com/usage',
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${credential}` },
      body: null,
      maximumResponseBytes: 16 * 1024,
      timeoutMs: 15_000,
      policy: { allowedPorts: [443], hostAllowlist: ['api.tavily.com'] },
      signal,
    });
    if (result.outcome === 'FAILED') throw result.error;
    const response = result.response;
    if (response.statusCode !== 200) throw new Error('TAVILY_USAGE_UNAVAILABLE');
    try {
      const usage = TavilyUsageSchema.parse(JSON.parse(response.body.toString('utf8')));
      const currentPlan = usage.account.current_plan.toLowerCase();
      if (!INCLUDED_PLANS.has(currentPlan)) throw new Error('TAVILY_PLAN_COST_UNVERIFIED');
      const accountRemaining = usage.account.plan_limit - usage.account.plan_usage;
      const keyRemaining = usage.key.limit === null ? accountRemaining : usage.key.limit - usage.key.usage;
      return {
        remainingCredits: Math.max(0, Math.min(keyRemaining, accountRemaining)),
        currentPlan,
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'TAVILY_PLAN_COST_UNVERIFIED') throw error;
      throw new Error('TAVILY_USAGE_INVALID');
    }
  }

  async search(input: {
    readonly query: string;
    readonly maxResults: 5;
    readonly credential: string;
    readonly signal: AbortSignal;
  }): Promise<TavilySearchOutcome> {
    const body = Buffer.from(
      JSON.stringify({
        query: input.query,
        topic: 'general',
        search_depth: 'basic',
        max_results: input.maxResults,
        include_answer: false,
        include_raw_content: false,
        include_images: false,
      }),
      'utf8',
    );
    const result = await this.transport.request({
      url: TAVILY_SEARCH_ENDPOINT,
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${input.credential}`,
        'content-type': 'application/json',
      },
      body,
      maximumResponseBytes: 512 * 1024,
      timeoutMs: 15_000,
      policy: { allowedPorts: [443], hostAllowlist: ['api.tavily.com'] },
      signal: input.signal,
    });
    if (result.outcome === 'FAILED') return { outcome: 'TRANSPORT_FAILED', sendFact: result.sendFact, error: result.error };
    const response = result.response;
    if (response.statusCode === 401 || response.statusCode === 403) return { outcome: 'FAILED', code: 'AUTH_REQUIRED', retryAfterMs: null };
    if (response.statusCode === 429) return { outcome: 'FAILED', code: 'RATE_LIMITED', retryAfterMs: retryAfterMs(response.headers['retry-after']) };
    if (response.statusCode === 432) return { outcome: 'FAILED', code: 'QUOTA_POOL_EXHAUSTED', retryAfterMs: null };
    if (response.statusCode === 433) return { outcome: 'FAILED', code: 'BILLING_LIMIT_REACHED', retryAfterMs: null };
    if (response.statusCode >= 500 && response.statusCode <= 599) return { outcome: 'FAILED', code: 'RETRYABLE_PROVIDER_FAILURE', retryAfterMs: null };
    if (response.statusCode !== 200) return { outcome: 'FAILED', code: 'PROVIDER_RESPONSE_INVALID', retryAfterMs: null };
    try {
      const parsed = TavilyResponseSchema.parse(JSON.parse(response.body.toString('utf8')));
      return {
        outcome: 'SUCCEEDED',
        providerRequestId: parsed.request_id ?? null,
        actualCredits: 1,
        results: parsed.results.map((result) => ({
          title: result.title,
          url: result.url,
          snippet: result.content,
          score: result.score ?? null,
          publishedAtMs: publishedAtMs(result.published_date),
        })),
      };
    } catch {
      return { outcome: 'FAILED', code: 'PROVIDER_RESPONSE_INVALID', retryAfterMs: null };
    }
  }
}
