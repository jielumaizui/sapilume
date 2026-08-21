import { describe, expect, it } from 'vitest';
import { CognitionModelPermanentFailure } from '../../modules/cognition/cognition-model-port.js';
import { OpenAiCompatibleRerankerAdapter } from './openai-compatible-reranker-adapter.js';

const NAMESPACE = 'A'.repeat(43);
const ALIAS_A = `r1.${NAMESPACE}.${'B'.repeat(22)}`;
const ALIAS_B = `r1.${NAMESPACE}.${'C'.repeat(22)}`;

const config = (results: unknown[]) => ({
  endpointUrl: 'https://models.example.test/v1/rerank',
  modelId: 'rerank-v1',
  credentialSecret: 'test-secret',
  destination: {
    scheme: 'https' as const,
    host: 'models.example.test',
    port: 443,
    basePath: '/v1/rerank',
    tls: 'required' as const,
    proxy: 'none' as const,
    redirect: 'deny' as const,
    transport: 'https-fetch/1' as const,
  },
  transport: async () =>
    new Response(JSON.stringify({ model: 'rerank-v1', results }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
});

const request = {
  query: 'which statement applies?',
  candidates: [
    { alias: ALIAS_A, text: 'first eligible statement' },
    { alias: ALIAS_B, text: 'second eligible statement' },
  ],
};

const options = () => ({
  deadlineMs: Date.now() + 1_000,
  signal: new AbortController().signal,
});

describe('OpenAiCompatibleRerankerAdapter', () => {
  it('sends only opaque aliases and accepts one exact response alias set', async () => {
    let sentBody: unknown;
    const adapter = new OpenAiCompatibleRerankerAdapter({
      endpointUrl: 'https://models.example.test/v1/rerank',
      modelId: 'rerank-v1',
      credentialSecret: 'test-secret',
      destination: {
        scheme: 'https',
        host: 'models.example.test',
        port: 443,
        basePath: '/v1/rerank',
        tls: 'required',
        proxy: 'none',
        redirect: 'deny',
        transport: 'https-fetch/1',
      },
      transport: async (_url, init) => {
        sentBody = JSON.parse(init.body) as unknown;
        return new Response(
          JSON.stringify({
            model: 'rerank-v1',
            results: [
              { alias: ALIAS_B, relevance_score: 0.9 },
              { alias: ALIAS_A, relevance_score: 0.4 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    await expect(adapter.rerank(request, options())).resolves.toEqual([ALIAS_B, ALIAS_A]);

    expect(sentBody).toEqual({
      model: 'rerank-v1',
      query: 'which statement applies?',
      candidates: [
        { alias: ALIAS_A, text: 'first eligible statement' },
        { alias: ALIAS_B, text: 'second eligible statement' },
      ],
    });
    expect(JSON.stringify(sentBody)).not.toMatch(/cognition|revision|source|grant|deletion|provenance/iu);
  });

  it('derives one deterministic order from scores, not provider array order', async () => {
    const adapter = new OpenAiCompatibleRerankerAdapter(
      config([
        { alias: ALIAS_A, relevance_score: 0.4 },
        { alias: ALIAS_B, relevance_score: 0.9 },
      ]),
    );

    await expect(adapter.rerank(request, options())).resolves.toEqual([ALIAS_B, ALIAS_A]);
  });

  it.each([
    { results: [{ alias: ALIAS_A, relevance_score: 0.9 }] },
    {
      results: [
        { alias: ALIAS_A, relevance_score: 0.9 },
        { alias: ALIAS_A, relevance_score: 0.4 },
      ],
    },
    {
      results: [
        { alias: ALIAS_A, relevance_score: 0.9 },
        { alias: `r1.${NAMESPACE}.${'D'.repeat(22)}`, relevance_score: 0.4 },
      ],
    },
  ])('rejects missing, duplicate and foreign response aliases as one invalid result', async ({ results }) => {
    const adapter = new OpenAiCompatibleRerankerAdapter(config(results));
    await expect(adapter.rerank(request, options())).rejects.toBeInstanceOf(CognitionModelPermanentFailure);
  });
});
