import { OpenAiCompatibleCognitionModelAdapter, type ModelTransport } from '../adapters/cognition-model/openai-compatible-adapter.js';
import { OpenAiCompatibleEmbeddingAdapter } from '../adapters/remote-model/openai-compatible-embedding-adapter.js';
import { OpenAiCompatibleRerankerAdapter } from '../adapters/remote-model/openai-compatible-reranker-adapter.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';
import type { ModelDestinationPolicy } from '../modules/user-control/user-control-contract.js';

export function buildRemoteModelAdapterFactories(transport: ModelTransport | undefined, configurationCatalog: ConfigurationCatalog) {
  const cognitionAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
  }): OpenAiCompatibleCognitionModelAdapter =>
    new OpenAiCompatibleCognitionModelAdapter({
      ...input,
      ...(transport === undefined ? {} : { transport: transport }),
      totalAttempts: configurationCatalog.effectiveModelTotalAttempts(),
      maxStructuredRepairs: configurationCatalog.effectiveModelStructuredRepairs(),
    });
  const embeddingAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
    dimension: number;
  }): OpenAiCompatibleEmbeddingAdapter =>
    new OpenAiCompatibleEmbeddingAdapter({
      ...input,
      ...(transport === undefined ? {} : { transport: transport }),
    });
  const rerankerAdapterFactory = (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: ModelDestinationPolicy;
  }): OpenAiCompatibleRerankerAdapter =>
    new OpenAiCompatibleRerankerAdapter({
      ...input,
      ...(transport === undefined ? {} : { transport: transport }),
    });
  return { cognitionAdapterFactory, embeddingAdapterFactory, rerankerAdapterFactory };
}
