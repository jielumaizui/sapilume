import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { baselineReadModelPublication, type ReadModelPublicationStrategy } from '../composition/read-model-publication.js';
import { windowsReadModelPublication } from '../composition/windows-read-model-publication.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { ReadModelStatusReader } from '../support/read-models/read-model-status.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import { commitFileFixture } from './source-evidence-fixture.js';

export function createGlobalReadModelsTestHarness() {
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];

  const setupWithPublication = async (publication: ReadModelPublicationStrategy) => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-read-models-'));
    directories.push(directory);
    const databasePath = join(directory, 'sapilume.db');
    const database = openDatabase(databasePath, 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const store = new ReadModelStore(database);
    const readModelStatus = new ReadModelStatusReader(store, () =>
      new SqliteDataLifecycleRepository(database, new ReadModelStore(database)).ownerGenerations(),
    );
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, store), {
      deletionBarrierFor: () => null,
    });
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'import-1',
      fileOriginId: 'file-origin-1',
      userId: 'user-1',
      mode: 'IMPORT_AND_DISTILL',
      displayName: 'global.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from('global knowledge'),
      target: null,
      receivedAtMs: 10,
    });
    const cognition = new SqliteCognitionRepository(database, store);
    cognition.insertTrigger({
      triggerId: 'trigger-1',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: imported.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test-v1',
      priority: 1,
      createdAtMs: 11,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    cognition.insertOperation({
      operationId: 'operation-1',
      operationKind: 'INTERPRETATION',
      triggerId: 'trigger-1',
      state: 'completed',
      inputDigest: 'input-digest',
      permissionSnapshot: null,
      interpretationRounds: 1,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: 'revision-1',
      failureCode: null,
      createdAtMs: 11,
      updatedAtMs: 12,
      terminalAtMs: 12,
    });
    cognition.insertCognitionWithFirstRevision({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'One user has one global cognition space.',
      type: 'UserDecision',
      applicability: {
        summary: 'Sapilume architecture',
        activities: ['architecture'],
        objects: [],
        toolsTechnologies: ['Sapilume'],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0,
      assertion: 'USER_CONFIRMED',
      createdByOperationId: 'operation-1',
      basisSpanRefs: [
        {
          evidenceSpanId: imported.evidenceSpanId,
          sourceRevisionId: imported.sourceRevisionId,
          sourceId: imported.sourceId,
          ordinal: 0,
        },
      ],
      createdAtMs: 12,
    });
    const sources = new SourceLibraryReadModel(database, publication.sourceSelection);
    const workshop = new CognitionWorkshopReadModel(database);
    const hive = new CognitionHiveReadModel(database, publication.hiveCellWrite);
    const garden = new GardenSummaryReadModel(database);
    const needsAttention = new NeedsAttention(database);
    const maintenance = new ReadModelMaintenance({
      store,
      sources,
      workshop,
      hive,
      moc: new CognitionMocReadModel(database),
      garden,
      needsAttention,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 1_000,
      receiptBatchLimits: publication.receiptBatchLimits,
    });
    return {
      databasePath,
      database,
      imported,
      cognition,
      sourceEvidence,
      store,
      readModelStatus,
      sources,
      workshop,
      hive,
      garden,
      needsAttention,
      maintenance,
    };
  };

  const setup = async () => {
    return setupWithPublication(baselineReadModelPublication);
  };

  const setupWindows = async () => {
    return setupWithPublication(windowsReadModelPublication);
  };

  const drainReadModels = async (maintenance: ReadModelMaintenance, nowMs = Number.MAX_SAFE_INTEGER - 1_000): Promise<void> => {
    for (let quantum = 0; quantum < 100_000; quantum += 1) {
      const claim = maintenance.claimDue(nowMs, 1)[0];
      if (claim === undefined) return;
      await maintenance.executeClaim(claim, new AbortController().signal);
    }
    throw new Error('read-model test drain exceeded its 100,000-quantum safety bound');
  };

  const cleanup = (): void => {
    while (databases.length > 0) {
      const database = databases.pop();
      if (database?.isOpen === true) database.close();
    }
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
  };

  return { setup, setupWindows, setupWithPublication, drainReadModels, cleanup };
}
