import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { SqliteCognitionVectorStore } from '../adapters/sqlite/cognition-vector-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import { CognitionVectorGeneration, type EmbeddingAdapterFactory } from '../modules/context/cognition-vector-generation.js';
import type { DataLifecycle, DeletionRetryPolicy } from '../modules/data-lifecycle/data-lifecycle.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { type ActivitySupportProjection, recordActivityWithAttention } from '../support/activity-log-support.js';

export function buildCognitionVectorGeneration(input: {
  readonly database: SqliteDatabase;
  readonly cognition: Cognition;
  readonly dataLifecycle: DataLifecycle;
  readonly userControl: UserControl;
  readonly credentials: SecureCredentialStore;
  readonly adapterFactory: EmbeddingAdapterFactory;
  readonly retryPolicy: DeletionRetryPolicy;
  readonly claimLeaseMs: number;
  readonly supportProjection: ActivitySupportProjection;
}): CognitionVectorGeneration {
  return new CognitionVectorGeneration({
    store: new SqliteCognitionVectorStore(input.database),
    source: input.cognition,
    dataLifecycle: input.dataLifecycle,
    profiles: () => input.userControl.listCognitionModelProfiles(),
    userId: () => input.userControl.getState().userId,
    credentials: input.credentials,
    credentialService: modelProfileCredentialService('EMBEDDING'),
    adapterFactory: input.adapterFactory,
    retryPolicy: input.retryPolicy,
    claimLeaseMs: input.claimLeaseMs,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        input.supportProjection,
        'BACKGROUND_WORK_FAILED',
        'cognition-vector-generation',
        failure.generationId,
        `vector generation failed for ${failure.revisionId} (${failure.errorCode})`,
      );
    },
  });
}
