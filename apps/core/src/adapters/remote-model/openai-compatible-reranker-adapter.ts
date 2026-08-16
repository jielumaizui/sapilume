import { z } from 'zod';
import {
  CognitionModelPermanentFailure,
  type CognitionModelCallOptions,
} from '../../modules/cognition/cognition-model-port.js';
import {
  RERANKER_CANDIDATE_TEXT_MAX_UTF8_BYTES,
  RERANKER_QUERY_MAX_UTF8_BYTES,
  type RerankerModelPort,
} from '../../modules/context/reranker-model-port.js';
import { OPAQUE_MODEL_REQUEST_ALIAS_PATTERN } from '../../modules/context/opaque-model-request-alias.js';
import {
  RERANKER_CANDIDATE_LIMIT_MAX,
  type ModelDestinationPolicy,
} from '../../modules/user-control/user-control-contract.js';
import {
  assertOpenAiCompatibleTransportConfig,
  postOpenAiCompatibleJson,
  type ModelTransport,
} from './openai-compatible-transport.js';

const OpaqueAliasSchema = z.string().regex(OPAQUE_MODEL_REQUEST_ALIAS_PATTERN);
const RerankerEnvelopeSchema = z.object({
  model: z.string().min(1),
  results: z.array(z.object({
    alias: OpaqueAliasSchema,
    relevance_score: z.number().finite(),
  }).strict()),
}).strict();

export interface OpenAiCompatibleRerankerAdapterConfig {
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly credentialSecret: string | null;
  readonly destination: ModelDestinationPolicy;
  readonly transport?: ModelTransport | undefined;
}

function invalidInput(message: string): CognitionModelPermanentFailure {
  return new CognitionModelPermanentFailure('MODEL_ENDPOINT_INVALID', message);
}

/** Remote reranker adapter that exposes only request-local opaque aliases. */
export class OpenAiCompatibleRerankerAdapter implements RerankerModelPort {
  constructor(private readonly config: OpenAiCompatibleRerankerAdapterConfig) {
    assertOpenAiCompatibleTransportConfig(config);
    if (config.modelId.trim().length === 0) throw invalidInput('reranker model id is empty');
  }

  async rerank(
    input: Parameters<RerankerModelPort['rerank']>[0],
    options: CognitionModelCallOptions,
  ): Promise<readonly string[]> {
    if (
      Buffer.byteLength(input.query, 'utf8') < 1 ||
      Buffer.byteLength(input.query, 'utf8') > RERANKER_QUERY_MAX_UTF8_BYTES ||
      input.candidates.length < 1 ||
      input.candidates.length > RERANKER_CANDIDATE_LIMIT_MAX
    ) {
      throw invalidInput('reranker query or candidate count is outside its bound');
    }

    const aliases = new Set<string>();
    for (const candidate of input.candidates) {
      if (
        !OpaqueAliasSchema.safeParse(candidate.alias).success ||
        Buffer.byteLength(candidate.text, 'utf8') < 1 ||
        Buffer.byteLength(candidate.text, 'utf8') > RERANKER_CANDIDATE_TEXT_MAX_UTF8_BYTES ||
        aliases.has(candidate.alias)
      ) {
        throw invalidInput('reranker candidate alias or text is invalid');
      }
      aliases.add(candidate.alias);
    }

    const envelope = RerankerEnvelopeSchema.safeParse(await postOpenAiCompatibleJson(
      this.config,
      { model: this.config.modelId, query: input.query, candidates: input.candidates },
      options,
      null,
    ));
    if (!envelope.success) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the endpoint returned an invalid reranker envelope',
      );
    }
    if (envelope.data.model !== this.config.modelId) {
      throw new CognitionModelPermanentFailure(
        'MODEL_IDENTITY_DRIFT',
        'the endpoint answered for a different reranker model identity',
      );
    }
    const returnedAliases = envelope.data.results.map(({ alias }) => alias);
    if (
      returnedAliases.length !== aliases.size ||
      new Set(returnedAliases).size !== returnedAliases.length ||
      returnedAliases.some((alias) => !aliases.has(alias))
    ) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the endpoint did not return the exact reranker alias set',
      );
    }
    const inputOrder = new Map(input.candidates.map(({ alias }, index) => [alias, index]));
    return [...envelope.data.results]
      .sort((left, right) =>
        right.relevance_score - left.relevance_score ||
        inputOrder.get(left.alias)! - inputOrder.get(right.alias)!)
      .map(({ alias }) => alias);
  }
}
