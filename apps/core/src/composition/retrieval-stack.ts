import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { CognitionReadPort } from '../modules/cognition/cognition-contract.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { autonomyModelSourcePolicy } from './autonomy-model-source-policy.js';
import type { CognitionVectorGeneration, EmbeddingAdapterFactory } from '../modules/context/cognition-vector-generation.js';
import { ContextWorkerPool } from '../modules/context/context-worker-pool.js';
import { EmbeddingQueryStage } from '../modules/context/embedding-query-stage.js';
import { HybridRetrievalSelector } from '../modules/context/hybrid-retrieval-selector.js';
import { RerankerStage, type RerankerAdapterFactory } from '../modules/context/reranker-stage.js';

/** Builds the one Context-owned retrieval composition. Keeping this lifecycle
 * boundary together prevents CoreStack from separately wiring a Search path
 * or a second profile/permission resolver. */
export function buildRetrievalStack(input: {
  readonly databasePath: string;
  readonly vectors: CognitionVectorGeneration;
  readonly cognition: CognitionReadPort;
  readonly dataLifecycle: DataLifecycle;
  readonly database: SqliteDatabase;
  readonly userControl: UserControl;
  readonly credentials: SecureCredentialStore;
  readonly embeddingCredentialService: string;
  readonly embeddingAdapterFactory: EmbeddingAdapterFactory;
  readonly rerankerCredentialService: string;
  readonly rerankerAdapterFactory: RerankerAdapterFactory;
}): { readonly worker: ContextWorkerPool; readonly selector: HybridRetrievalSelector } {
  const worker = new ContextWorkerPool({ databasePath: input.databasePath });
  return {
    worker,
    selector: new HybridRetrievalSelector({
      worker,
      cognition: input.cognition,
      embeddingQuery: new EmbeddingQueryStage({
        vectors: input.vectors,
        dataLifecycle: input.dataLifecycle,
        profiles: () => input.userControl.listCognitionModelProfiles(),
        userId: () => input.userControl.getState().userId,
        sourceAllowed: autonomyModelSourcePolicy(input.database),
        credentials: input.credentials,
        credentialService: input.embeddingCredentialService,
        adapterFactory: input.embeddingAdapterFactory,
      }),
      reranker: new RerankerStage({
        cognition: input.cognition,
        dataLifecycle: input.dataLifecycle,
        profiles: () => input.userControl.listCognitionModelProfiles(),
        userId: () => input.userControl.getState().userId,
        sourceAllowed: autonomyModelSourcePolicy(input.database),
        credentials: input.credentials,
        credentialService: input.rerankerCredentialService,
        adapterFactory: input.rerankerAdapterFactory,
        deadlineNowMs: () => performance.now(),
        wallNowMs: () => Date.now(),
      }),
      deadlineNowMs: () => performance.now(),
      wallNowMs: () => Date.now(),
    }),
  };
}
