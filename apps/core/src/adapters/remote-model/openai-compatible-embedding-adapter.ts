import { z } from 'zod';
import {
  CognitionModelPermanentFailure,
  type CognitionModelCallOptions,
} from '../../modules/cognition/cognition-model-port.js';
import {
  EMBEDDING_INPUT_MAX_UTF8_BYTES,
  type EmbeddingModelPort,
} from '../../modules/context/embedding-model-port.js';
import type { ModelDestinationPolicy } from '../../modules/user-control/user-control-contract.js';
import {
  assertOpenAiCompatibleTransportConfig,
  postOpenAiCompatibleJson,
  type ModelTransport,
} from './openai-compatible-transport.js';

export interface OpenAiCompatibleEmbeddingAdapterConfig {
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly credentialSecret: string | null;
  readonly destination: ModelDestinationPolicy;
  readonly dimension: number;
  readonly transport?: ModelTransport | undefined;
}

const EmbeddingEnvelopeSchema = z
  .object({
    model: z.string().min(1),
    data: z.array(z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number().finite()),
    }).passthrough()).length(1),
  })
  .passthrough();

function normalizeL2(values: readonly number[]): Float32Array | null {
  let squaredMagnitude = 0;
  for (const value of values) squaredMagnitude += value * value;
  if (!Number.isFinite(squaredMagnitude) || squaredMagnitude <= 0) return null;
  const magnitude = Math.sqrt(squaredMagnitude);
  const normalized = Float32Array.from(values, (value) => value / magnitude);
  return normalized.every(Number.isFinite) ? normalized : null;
}

/** OpenAI-compatible `/v1/embeddings` adapter with exact model/dimension identity. */
export class OpenAiCompatibleEmbeddingAdapter implements EmbeddingModelPort {
  constructor(private readonly config: OpenAiCompatibleEmbeddingAdapterConfig) {
    assertOpenAiCompatibleTransportConfig(config);
    if (
      config.modelId.trim().length === 0 ||
      !Number.isSafeInteger(config.dimension) ||
      config.dimension < 1 ||
      config.dimension > 16_384
    ) {
      throw new CognitionModelPermanentFailure(
        'MODEL_ENDPOINT_INVALID',
        'embedding model id or dimension is outside its bound',
      );
    }
  }

  async embed(
    input: string,
    options: CognitionModelCallOptions,
  ): Promise<Float32Array> {
    const inputBytes = Buffer.byteLength(input, 'utf8');
    if (inputBytes < 1 || inputBytes > EMBEDDING_INPUT_MAX_UTF8_BYTES) {
      throw new CognitionModelPermanentFailure(
        'MODEL_ENDPOINT_INVALID',
        'embedding input exceeds the UTF-8 byte bound',
      );
    }
    const envelope = EmbeddingEnvelopeSchema.safeParse(
      await postOpenAiCompatibleJson(
        this.config,
        { model: this.config.modelId, input: [input], encoding_format: 'float' },
        options,
        null,
      ),
    );
    if (!envelope.success) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the endpoint returned an invalid embedding envelope',
      );
    }
    if (envelope.data.model !== this.config.modelId) {
      throw new CognitionModelPermanentFailure(
        'MODEL_IDENTITY_DRIFT',
        'the endpoint answered for a different embedding model identity',
      );
    }
    const item = envelope.data.data[0];
    if (item === undefined || item.index !== 0 || item.embedding.length !== this.config.dimension) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the endpoint returned an unexpected embedding dimension or index',
      );
    }
    const normalized = normalizeL2(item.embedding);
    if (normalized === null) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the endpoint returned a zero or non-finite embedding',
      );
    }
    return normalized;
  }
}
