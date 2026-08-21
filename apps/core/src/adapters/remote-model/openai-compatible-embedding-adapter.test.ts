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
