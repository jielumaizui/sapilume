import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { ContextEvidencePackagerPort } from '../modules/context/context-contract.js';
import type { EvidenceAnswerStage } from '../modules/context/evidence-answer-stage.js';
import type { DataLifecycleOwnerGenerations, DeletionRetryPolicy } from '../modules/data-lifecycle/data-lifecycle.js';
import type { NeedsAttention } from '../support/needs-attention.js';
import { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../support/read-models/garden-summary-read-model.js';
import { GlobalDiscoveryReadModel, type GlobalRetrievalSelectorPort } from '../support/read-models/global-discovery-read-model.js';
import { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { ReadModelStatusReader } from '../support/read-models/read-model-status.js';
import type { ReadModelStore } from '../support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';

/** One composition boundary for every rebuildable global reading surface. */
export function buildReadModelStack(input: {
  readonly database: SqliteDatabase;
  readonly store: ReadModelStore;
  readonly publication: ReadModelPublicationStrategy;
  readonly selector: GlobalRetrievalSelectorPort;
  readonly evidencePackager: ContextEvidencePackagerPort;
  readonly evidenceAnswer: EvidenceAnswerStage;
  readonly userId: () => string;
  readonly ownerGenerations: () => DataLifecycleOwnerGenerations;
  readonly needsAttention: NeedsAttention;
  readonly retryPolicy: DeletionRetryPolicy;
  readonly claimLeaseMs: number;
}) {
  const sources = new SourceLibraryReadModel(input.database, input.publication.sourceSelection);
  const workshop = new CognitionWorkshopReadModel(input.database);
  const hive = new CognitionHiveReadModel(input.database, input.publication.hiveCellWrite);
  const moc = new CognitionMocReadModel(input.database);
  const garden = new GardenSummaryReadModel(input.database);
  return {
    sources,
    workshop,
    hive,
    moc,
    discovery: new GlobalDiscoveryReadModel(input.database, garden, input.selector, input.evidencePackager, input.evidenceAnswer, input.userId),
    status: new ReadModelStatusReader(input.store, input.ownerGenerations),
    maintenance: new ReadModelMaintenance({
      store: input.store,
      sources,
      workshop,
      hive,
      moc,
      garden,
      needsAttention: input.needsAttention,
      retryPolicy: input.retryPolicy,
      claimLeaseMs: input.claimLeaseMs,
      receiptBatchLimits: input.publication.receiptBatchLimits,
    }),
  };
}
