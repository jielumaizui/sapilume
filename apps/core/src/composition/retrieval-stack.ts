import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { CognitionModelProfile } from '../modules/user-control/user-control-contract.js';
import {
  type CognitionVectorGeneration,
  type EmbeddingAdapterFactory,
} from '../modules/context/cognition-vector-generation.js';
import { ContextWorkerPool } from '../modules/context/context-worker-pool.js';
import { EmbeddingQueryStage } from '../modules/context/embedding-query-stage.js';
import { HybridRetrievalSelector } from '../modules/context/hybrid-retrieval-selector.js';

/** Builds the one Context-owned retrieval composition. Keeping this lifecycle
 * boundary together prevents CoreStack from separately wiring a Search path
 * or a second profile/permission resolver. */
export function buildRetrievalStack(input: {
  readonly databasePath: string;
  readonly vectors: CognitionVectorGeneration;
  readonly dataLifecycle: DataLifecycle;
  readonly profiles: () => readonly CognitionModelProfile[];
  readonly userId: () => string;
  readonly credentials: SecureCredentialStore;
  readonly credentialService: string;
  readonly adapterFactory: EmbeddingAdapterFactory;
}): { readonly worker: ContextWorkerPool; readonly selector: HybridRetrievalSelector } {
  const worker = new ContextWorkerPool({ databasePath: input.databasePath });
  return {
    worker,
    selector: new HybridRetrievalSelector({
      worker,
      embeddingQuery: new EmbeddingQueryStage({
        vectors: input.vectors,
        dataLifecycle: input.dataLifecycle,
        profiles: input.profiles,
        userId: input.userId,
        credentials: input.credentials,
        credentialService: input.credentialService,
        adapterFactory: input.adapterFactory,
      }),
      deadlineNowMs: () => performance.now(),
      wallNowMs: () => Date.now(),
    }),
  };
}
