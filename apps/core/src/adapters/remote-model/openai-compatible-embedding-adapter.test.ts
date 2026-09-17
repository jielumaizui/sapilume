import { describe, expect, it, vi } from 'vitest';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { CognitionModelPermanentFailure } from '../../modules/cognition/cognition-model-port.js';
import { OpenAiCompatibleEmbeddingAdapter } from './openai-compatible-embedding-adapter.js';
import type { ModelTransport } from './openai-compatible-transport.js';

const endpointUrl = 'https://models.example.com/v1/embeddings';
const destination = freezeModelDestination(endpointUrl)!;

function adapter(envelope: unknown) {
  const transport = vi.fn<ModelTransport>(
    async () =>
      new Response(JSON.stringify(envelope), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  return {
    transport,
    adapter: new OpenAiCompatibleEmbeddingAdapter({
      endpointUrl,
      destination,
      modelId: 'embed-v1',
      credentialSecret: 'secret',
      dimension: 2,
      transport,
    }),
  };
}

const options = () => ({
  deadlineMs: Date.now() + 5_000,
  signal: new AbortController().signal,
});

describe('OpenAiCompatibleEmbeddingAdapter', () => {
  it('sends one exact document and L2-normalizes its finite vector', async () => {
    const { adapter: subject, transport } = adapter({
      model: 'embed-v1',
      data: [{ index: 0, embedding: [3, 4] }],
    });
    const result = await subject.embed('first', options());
    expect([...result]).toEqual([0.6000000238418579, 0.800000011920929]);
    expect(JSON.parse(transport.mock.calls[0]![1].body)).toEqual({
      model: 'embed-v1',
      input: ['first'],
      encoding_format: 'float',
    });
    expect(transport.mock.calls[0]![1].redirect).toBe('manual');
  });

  it('counts a sent evaluation attempt once and preserves reported usage', async () => {
    const { adapter: subject, transport } = adapter({
      model: 'embed-v1',
      data: [{ index: 0, embedding: [1, 0] }],
      usage: { prompt_tokens: 7, total_tokens: 7 },
    });
    const beforeSend = vi.fn();
    const settle = vi.fn();
    await subject.embed('first', { ...options(), attempt: { beforeSend, settle } });
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith({
      state: 'COMPLETED',
      inputTokens: 7,
      outputTokens: null,
      latencyMs: expect.any(Number),
      errorCode: null,
      responseModelId: 'embed-v1',
    });
    const blocked = new Error('BUDGET_EXHAUSTED');
    beforeSend.mockImplementationOnce(() => {
      throw blocked;
    });
    await expect(subject.embed('second', { ...options(), attempt: { beforeSend, settle } })).rejects.toBe(blocked);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('rejects a response returned after the deadline by a transport that ignores abort', async () => {
    const transport: ModelTransport = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      return new Response(JSON.stringify({ model: 'embed-v1', data: [{ index: 0, embedding: [1, 0] }] }), { status: 200 });
    };
    const subject = new OpenAiCompatibleEmbeddingAdapter({
      endpointUrl,
      destination,
      modelId: 'embed-v1',
      credentialSecret: 'secret',
      dimension: 2,
      transport,
    });
    const settle = vi.fn();
    await expect(subject.embed('first', { ...options(), deadlineMs: Date.now() + 100, attempt: { beforeSend: vi.fn(), settle } })).rejects.toMatchObject({
      code: 'MODEL_REQUEST_TIMEOUT',
    });
    expect(settle).toHaveBeenCalledWith({
      state: 'FAILED',
      inputTokens: null,
      outputTokens: null,
      latencyMs: expect.any(Number),
      errorCode: 'MODEL_REQUEST_TIMEOUT',
      responseModelId: null,
    });
  });

  it.each([
    { model: 'other', data: [{ index: 0, embedding: [1, 0] }] },
    { model: 'embed-v1', data: [{ index: 0, embedding: [1] }] },
    { model: 'embed-v1', data: [{ index: 0, embedding: [0, 0] }] },
    {
      model: 'embed-v1',
      data: [
        { index: 0, embedding: [1, 0] },
        { index: 0, embedding: [0, 1] },
      ],
    },
    { model: 'embed-v1', data: [] },
  ])('rejects malformed model/dimension/vector/index envelopes without a fallback', async (envelope) => {
    const { adapter: subject, transport } = adapter(envelope);
    await expect(subject.embed('first', options())).rejects.toBeInstanceOf(CognitionModelPermanentFailure);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('rejects over-bound input before transport egress', async () => {
    const { adapter: subject, transport } = adapter({ model: 'embed-v1', data: [] });
    await expect(subject.embed('x'.repeat(16 * 1024 + 1), options())).rejects.toMatchObject({
      code: 'MODEL_ENDPOINT_INVALID',
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects an empty document before transport egress', async () => {
    const { adapter: subject, transport } = adapter({ model: 'embed-v1', data: [] });
    await expect(subject.embed('', options())).rejects.toMatchObject({
      code: 'MODEL_ENDPOINT_INVALID',
    });
    expect(transport).not.toHaveBeenCalled();
  });
});
