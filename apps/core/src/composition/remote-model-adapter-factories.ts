import { CapabilityBuildJsonAdapter } from '../adapters/remote-model/capability-build-json-adapter.js';
import { TaskQueryJsonAdapter } from '../adapters/remote-model/task-query-json-adapter.js';
import { ProblemAnalysisJsonAdapter } from '../adapters/remote-model/problem-analysis-json-adapter.js';
import { CognitionJsonModelAdapter, type ModelTransport } from '../adapters/cognition-model/cognition-json-adapter.js';
import { OpenAiCompatibleEmbeddingAdapter } from '../adapters/remote-model/openai-compatible-embedding-adapter.js';
import { OpenAiCompatibleRerankerAdapter } from '../adapters/remote-model/openai-compatible-reranker-adapter.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';
import type { ModelDestinationPolicy } from '../modules/user-control/user-control-contract.js';
import type { CognitionModelAdapterInput } from './cognition-model-resolver.js';

export function buildRemoteModelAdapterFactories(transport: ModelTransport | undefined, configurationCatalog: ConfigurationCatalog) {
  const cognitionAdapterFactory = (input: CognitionModelAdapterInput): CognitionJsonModelAdapter =>
    new CognitionJsonModelAdapter({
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
  const problemAnalysisAdapterFactory = (input: CognitionModelAdapterInput) =>
    new ProblemAnalysisJsonAdapter({ ...input, ...(transport === undefined ? {} : { transport }) });
  const capabilityBuildAdapterFactory = (input: CognitionModelAdapterInput) =>
    new CapabilityBuildJsonAdapter({ ...input, ...(transport === undefined ? {} : { transport }) });
  const taskQueryAdapterFactory = (input: CognitionModelAdapterInput) =>
    new TaskQueryJsonAdapter({ ...input, ...(transport === undefined ? {} : { transport }) });
  return {
    taskQueryAdapterFactory,
    capabilityBuildAdapterFactory,
    cognitionAdapterFactory,
    problemAnalysisAdapterFactory,
    embeddingAdapterFactory,
    rerankerAdapterFactory,
  };
}
