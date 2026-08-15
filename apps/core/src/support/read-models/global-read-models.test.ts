import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteCognitionRepository } from '../../adapters/sqlite/cognition-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { CognitionOrganizationStore } from '../../adapters/sqlite/cognition-organization-store.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  canonicalDataUseScopeJson,
  dataUseGrantCovers,
  dataUseScopeAllAny,
  exactDataUseScope,
  type DataUseScope,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import {
  CognitionHiveReadModel,
  HIVE_VIEWPORT_EDGES_SQL,
} from './cognition-hive-read-model.js';
import { CognitionWorkshopReadModel } from './cognition-workshop-read-model.js';
import {
  DELIVERY_GRANT_EXISTS,
  GardenSummaryReadModel,
} from './garden-summary-read-model.js';
import {
  READ_MODEL_RECEIPT_BATCH_LIMITS,
  ReadModelMaintenance,
} from './read-model-maintenance.js';
import { ReadModelStore } from './read-model-store.js';
import { ReadModelStatusReader } from './read-model-status.js';
import { SourceLibraryReadModel } from './source-library-read-model.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-read-models-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const store = new ReadModelStore(database);
  const readModelStatus = new ReadModelStatusReader(
    store,
    () => new SqliteDataLifecycleRepository(database, new ReadModelStore(database)).ownerGenerations(),
  );

  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(database, store),
    { deletionBarrierFor: () => null },
  );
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
    basisSpanRefs: [{
      evidenceSpanId: imported.evidenceSpanId,
      sourceRevisionId: imported.sourceRevisionId,
      sourceId: imported.sourceId,
      ordinal: 0,
    }],
    createdAtMs: 12,
  });
  const sources = new SourceLibraryReadModel(database);
  const workshop = new CognitionWorkshopReadModel(database);
  const hive = new CognitionHiveReadModel(database);
  const garden = new GardenSummaryReadModel(database);
  const maintenance = new ReadModelMaintenance({
    store,
    sources,
    workshop,
    hive,
    garden,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  return {
    database, imported, cognition, sourceEvidence, store, readModelStatus,
    sources, workshop, hive, garden, maintenance,
  };
}

async function drainReadModels(
  maintenance: ReadModelMaintenance,
  nowMs = Number.MAX_SAFE_INTEGER,
): Promise<void> {
  for (;;) {
    const claim = maintenance.claimDue(nowMs, 1)[0];
    if (claim === undefined) return;
    await maintenance.executeClaim(claim, new AbortController().signal);
  }
}

describe('global Support read models', () => {
  it('records a six-figure owner batch atomically without an unbounded SQL payload', async () => {
    const { database, store, readModelStatus } = await setup();
    const batchSize = 150_001;
    const receiptIds = store.recordOwnerChanges(Array.from({ length: batchSize }, (_, index) => ({
      space: 'sources' as const,
      ownerKind: 'SOURCE',
      ownerObjectId: `source-batch-${index}`,
      dueAtMs: 20,
      createdAtMs: 20 + index,
      summaryDelta: 0,
    })));

    expect(receiptIds).toHaveLength(batchSize);
    expect(new Set(receiptIds).size).toBe(batchSize);
    expect(database.get<{ count: number; maximum: number }>(
      `SELECT COUNT(*) AS count, MAX(owner_watermark) AS maximum
       FROM app_projection_work_receipts WHERE projection_kind = 'SOURCES'`,
    )).toEqual({ count: batchSize + 1, maximum: batchSize + 1 });
    expect(readModelStatus.status('sources')).toMatchObject({
      readiness: 'UPDATING',
      backlogCount: batchSize + 1,
    });
  });
  it('holds one projection batch at a time while a runner quantum drains the owner', async () => {
    const { database, store, maintenance } = await setup();
    await drainReadModels(maintenance, 20);
    store.recordOwnerChanges(Array.from({ length: 800 }, (_, index) => ({
      space: 'sources' as const,
      ownerKind: 'SOURCE',
      ownerObjectId: `bounded-source-${index}`,
      dueAtMs: 20,
      createdAtMs: 20,
      summaryDelta: 0,
    })));

    store.recordOwnerChange({
      space: 'workshop', ownerKind: 'OPERATION', ownerObjectId: 'bounded-operation',
      dueAtMs: 20, createdAtMs: 20,
      summaryDelta: 0,
    });

    for (let quantum = 0; quantum < 4; quantum += 1) {
      const claims = maintenance.claimDue(20, 4);
      expect(claims).toHaveLength(1);
      const claim = claims[0]!;
      const batch = (
        claim as typeof claim & { batch: { receipts: Array<{ space: keyof typeof READ_MODEL_RECEIPT_BATCH_LIMITS }> } }
      ).batch;
      const space = batch.receipts[0]!.space;
      expect(batch.receipts.every((receipt) => receipt.space === space)).toBe(true);
      expect(batch.receipts.length).toBeLessThanOrEqual(READ_MODEL_RECEIPT_BATCH_LIMITS[space]);
      expect(database.get(
        `SELECT COUNT(*) AS count
         FROM app_projection_work_receipts WHERE status = 'processing'`,
      )).toEqual({ count: batch.receipts.length });
      await maintenance.executeClaim(claim, new AbortController().signal);
      expect(database.get(
        `SELECT COUNT(*) AS count FROM app_projection_work_receipts WHERE status = 'processing'`,
      )).toEqual({ count: 0 });
    }
  });
  it('projects all four global surfaces from owner identities without request-side writes', async () => {
    const { database, imported, store, sources, workshop, hive, garden, maintenance } = await setup();
    expect(store.status('sources')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    expect(store.status('workshop')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    expect(store.status('hive')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    expect(store.status('garden')).toMatchObject({ readiness: 'UPDATING', backlogCount: 2 });

    await drainReadModels(maintenance, Date.now() + 1_000);

    expect(sources.row(imported.sourceId)).toMatchObject({
      sourceId: imported.sourceId,
      sourceKind: 'FILE',
      displayName: 'global.md',
      evidenceSpanCount: 1,
      referencedOperationCount: 1,
      coverageState: 'PROCESSED',
    });
    expect(sources.count({
      sourceKind: 'FILE',
      coverageState: 'PROCESSED',
      folderId: null,
      originAgentId: null,
      receivedAfterMs: 10,
      receivedBeforeMs: 11,
    })).toBe(1);
    expect(workshop.row('operation-1')).toMatchObject({
      operationId: 'operation-1',
      state: 'completed',
      resultRevisionId: 'revision-1',
    });
    expect(hive.cell('cognition-1')).toMatchObject({
      cognitionId: 'cognition-1',
      cognitiveRevisionId: 'revision-1',
      cognitionType: 'UserDecision',
    });
    expect(garden.read()).toEqual({
      allowedSources: 1,
      formingOperations: 0,
      formingProposals: 0,
      activeCognitions: 1,
      deliverableInfluences: 0,
    });
    for (const receipt of [
      { space: 'sources' as const, ownerObjectId: imported.sourceId, ownerWatermark: 1 },
      { space: 'workshop' as const, ownerObjectId: 'operation-1', ownerWatermark: 1 },
      { space: 'hive' as const, ownerObjectId: 'cognition-1', ownerWatermark: 1 },
      { space: 'garden' as const, ownerObjectId: 'cognition-1', ownerWatermark: 2 },
    ]) {
      expect(store.status(receipt.space)).toMatchObject({
        ownerWatermark: receipt.ownerWatermark,
        readiness: 'CURRENT',
        backlogCount: 0,
        lastErrorCode: null,
      });
    }

    const beforeReads = database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes;
    store.status('sources');
    sources.list({
      limit: 10,
      cursor: null,
      sourceKind: null,
      coverageState: null,
      folderId: null,
      originAgentId: null,
      receivedAfterMs: null,
      receivedBeforeMs: null,
    });
    workshop.list({
      limit: 10,
      cursor: null,
      snapshotHighRowId: workshop.snapshotHighRowId(),
      states: [],
    });
    hive.list({ limit: 10, cursor: null, cognitionType: null });
    hive.tile({ minTileQ: -1, maxTileQ: 1, minTileR: -1, maxTileR: 1, limit: 10 });
    garden.read();
    expect(database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes)
      .toBe(beforeReads);
  });

  it('expands a cognition operation receipt from immutable revisions for Hive and Garden', async () => {
    const { database, store, hive, garden, maintenance } = await setup();
    await drainReadModels(maintenance, Date.now() + 1_000);
    expect(hive.cell('cognition-1')).not.toBeNull();
    expect(garden.read().activeCognitions).toBe(1);

    database.run(`DELETE FROM app_cognition_hive_cells WHERE cognition_id = 'cognition-1'`);
    database.run(`DELETE FROM app_garden_cognition_contributions WHERE cognition_id = 'cognition-1'`);
    database.run(
      `UPDATE app_garden_summary
       SET active_cognitions = 0, deliverable_influences = 0
       WHERE summary_id = 1`,
    );
    for (const space of ['hive', 'garden'] as const) {
      store.recordOwnerChange({
        space,
        ownerKind: 'COGNITION_OPERATION',
        ownerObjectId: 'operation-1',
        dueAtMs: 20,
        createdAtMs: 20,
        summaryDelta: 0,
      });
    }

    await drainReadModels(maintenance, 20);
    expect(hive.cell('cognition-1')).toMatchObject({ cognitiveRevisionId: 'revision-1' });
    expect(garden.read().activeCognitions).toBe(1);
  });

  it('keeps the Garden delivery-grant SQL predicate equivalent to the owner coverage rule', async () => {
    const { database } = await setup();
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-2', 'codex', 'secondary', 1, 1)`);
    // A fresh space seeds generation 0; any real grantUse bumps it to 1 first
    // (grants are CHECKed generation >= 1), so the fixture starts from there.
    database.run(
      `UPDATE dl_data_use_generations SET current_generation = 1
       WHERE use_kind = 'CONTEXT_DELIVERY' AND current_generation = 0`,
    );
    const currentGeneration = database.get<{ current_generation: number }>(
      `SELECT current_generation FROM dl_data_use_generations
       WHERE use_kind = 'CONTEXT_DELIVERY'`,
    )!.current_generation;
    // The SQL predicate asks "exactly-one-agent grant shape"; the owner rule
    // answers the same question as coverage of a delivery to that named Agent.
    const ownerSaysDeliverable = (scope: DataUseScope) =>
      scope.agent.mode === 'EXACT' &&
      dataUseGrantCovers('CONTEXT_DELIVERY', scope, exactDataUseScope({ agent: scope.agent.value }));
    const shapes: ReadonlyArray<readonly [string, DataUseScope]> = [
      ['one exact Agent', exactDataUseScope({ agent: 'agent-1' })],
      ['another exact Agent', exactDataUseScope({ agent: 'agent-2' })],
      ['all-ANY scope never names a receiver', dataUseScopeAllAny()],
      ['Agent plus exact Source', exactDataUseScope({ agent: 'agent-1', source: 'source-1' })],
      ['Agent plus exact operation', exactDataUseScope({ agent: 'agent-1', operation: 'op-1' })],
      [
        'Agent plus exact model profile triple',
        exactDataUseScope({
          agent: 'agent-1', processingLocation: 'REMOTE', provider: 'provider-1', profileGeneration: 1,
        }),
      ],
      ['exact Source without an Agent', exactDataUseScope({ source: 'source-1' })],
      ['Agent plus exact binding', exactDataUseScope({ agent: 'agent-1', binding: 'binding-1' })],
    ];
    for (const [label, scope] of shapes) {
      database.run(`DELETE FROM dl_data_use_grants`);
      database.run(
        `INSERT INTO dl_data_use_grants (
           permission_id, use_kind, user_id, scope_json,
           state, generation, retention_policy, created_at_ms, updated_at_ms
         ) VALUES ('grant-shape', 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', ?, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
        canonicalDataUseScopeJson(scope),
        currentGeneration,
      );
      const sqlSaysDeliverable = database.get<{ n: number }>(
        `SELECT count(*) AS n FROM cg_cognitions AS cognition
         WHERE cognition.cognition_id = 'cognition-1' AND ${DELIVERY_GRANT_EXISTS}`,
      )!.n === 1;
      expect(sqlSaysDeliverable, label).toBe(ownerSaysDeliverable(scope));
    }
  });

  it('updates deliverable influence from permission, exception and temporal receipts', async () => {
    const { database, imported, cognition, store, garden, maintenance } = await setup();
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const nowMs = Date.now();
    const lifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, store));
    lifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: 'user-1',
      scope: exactDataUseScope({ agent: 'agent-1' }),
    });
    cognition.insertCognitionWithFirstRevision({
      cognitionId: 'cognition-temporal',
      revisionId: 'revision-temporal',
      statement: 'Temporal Garden contribution.',
      type: 'WorldClaim',
      applicability: {
        summary: 'Garden timing', activities: [], objects: [], toolsTechnologies: [],
        environments: [], audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: {
        kind: 'EFFECTIVE_DURING',
        effectiveFromMs: nowMs + 1_000,
        expiresAtMs: nowMs + 2_000,
      },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      basisSpanRefs: [{
        evidenceSpanId: imported.evidenceSpanId,
        sourceRevisionId: imported.sourceRevisionId,
        sourceId: imported.sourceId,
        ordinal: 0,
      }],
      createdAtMs: nowMs,
    });
    expect(database.get(
      `SELECT count(*) AS count FROM app_projection_work_receipts
       WHERE projection_kind = 'GARDEN' AND status = 'scheduled'`,
    )).toEqual({ count: 2 });

    await drainReadModels(maintenance, nowMs + 100);
    expect(garden.read().deliverableInfluences).toBe(1);
    expect(store.status('garden', nowMs + 100)).toMatchObject({
      readiness: 'CURRENT', backlogCount: 0,
    });
    const beforeEffectiveCacheGeneration = store.status(
      'garden',
      nowMs + 100,
    ).displayCacheGeneration;
    expect(store.status('garden', nowMs + 1_000)).toMatchObject({
      readiness: 'UPDATING', backlogCount: 1,
    });
    await drainReadModels(maintenance, nowMs + 1_000);
    expect(garden.read().deliverableInfluences).toBe(2);
    expect(store.status('garden', nowMs + 1_000)).toMatchObject({
      readiness: 'CURRENT', backlogCount: 0,
    });
    const effectiveCacheGeneration = store.status(
      'garden',
      nowMs + 1_000,
    ).displayCacheGeneration;
    expect(effectiveCacheGeneration).toBeGreaterThan(beforeEffectiveCacheGeneration);
    expect(store.status('garden', nowMs + 2_000)).toMatchObject({
      readiness: 'UPDATING', backlogCount: 1,
    });
    await drainReadModels(maintenance, nowMs + 2_000);
    expect(garden.read().deliverableInfluences).toBe(1);
    expect(store.status('garden', nowMs + 2_000)).toMatchObject({
      readiness: 'CURRENT', backlogCount: 0,
    });
    expect(store.status('garden', nowMs + 2_000).displayCacheGeneration)
      .toBeGreaterThan(effectiveCacheGeneration);

    const organization = new CognitionOrganizationStore(database, store);
    database.transaction(() => organization.setDeliveryException({
      cognitionId: 'cognition-1',
      agentRegistrationId: 'agent-1',
      decision: 'DENY',
      authorizedByUserId: 'user-1',
      nowMs: nowMs + 2_001,
    }));
    await drainReadModels(maintenance, nowMs + 2_001);
    expect(garden.read().deliverableInfluences).toBe(0);
  });

  it('updates the Garden source count from the single Sources receipt delta', async () => {
    const { database, imported, sourceEvidence, garden, maintenance } = await setup();
    await drainReadModels(maintenance);
    expect(garden.read().allowedSources).toBe(1);
    expect(database.get(
      `SELECT count(*) AS count
       FROM app_source_metadata_fts AS lexical
       JOIN app_source_library_rows AS source ON source.rowid = lexical.rowid
       WHERE source.source_id = ?`,
      imported.sourceId,
    )).toEqual({ count: 1 });

    expect(sourceEvidence.markSourceDeletePending(imported.sourceId, 1)).toMatchObject({
      sourceGeneration: 2,
    });
    await drainReadModels(maintenance);
    expect(garden.read().allowedSources).toBe(0);

    sourceEvidence.removeSourceContent(imported.sourceId, 2);
    await drainReadModels(maintenance);
    expect(garden.read().allowedSources).toBe(0);
    expect(database.all(
      `SELECT summary_delta FROM app_projection_work_receipts
       WHERE projection_kind = 'SOURCES' ORDER BY owner_watermark`,
    )).toEqual([
      { summary_delta: 1 },
      { summary_delta: -1 },
      { summary_delta: 0 },
    ]);
  });

  it('composes cache descriptors from Support and live DataLifecycle generations', async () => {
    const { database, store, readModelStatus } = await setup();
    expect(readModelStatus.status('sources')).toMatchObject({
      displayCacheGeneration: 2,
      permissionGeneration: 0,
      deletionGeneration: 0,
    });
    const gardenCacheGeneration = readModelStatus.status('garden').displayCacheGeneration;
    store.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'source-cache-change',
      dueAtMs: 19,
      createdAtMs: 19,
      summaryDelta: 0,
    });
    expect(readModelStatus.status('garden').displayCacheGeneration)
      .toBe(gardenCacheGeneration + 1);

    const lifecycle = new SqliteDataLifecycleRepository(database, new ReadModelStore(database));
    lifecycle.bumpUseGeneration('CONTEXT_DELIVERY', 20);
    lifecycle.bumpDeletionGeneration('source-1', 20);
    for (const space of ['sources', 'workshop', 'hive', 'garden'] as const) {
      expect(readModelStatus.status(space)).toMatchObject({
        permissionGeneration: 1,
        deletionGeneration: 1,
      });
    }
  });

  it('reads the DataLifecycle generation fence once for a four-space session snapshot', async () => {
    const { store } = await setup();
    let reads = 0;
    const status = new ReadModelStatusReader(store, () => {
      reads += 1;
      return { permissionGeneration: 4, deletionGeneration: 7 };
    });

    expect(status.all()).toMatchObject({
      sources: { permissionGeneration: 4, deletionGeneration: 7 },
      workshop: { permissionGeneration: 4, deletionGeneration: 7 },
      hive: { permissionGeneration: 4, deletionGeneration: 7 },
      garden: { permissionGeneration: 4, deletionGeneration: 7 },
    });
    expect(reads).toBe(1);
  });

  it('reports Garden updating while its Sources dependency is still converging', async () => {
    const { store, readModelStatus, maintenance } = await setup();
    await drainReadModels(maintenance);
    store.recordOwnerChange({
      space: 'sources', ownerKind: 'SOURCE', ownerObjectId: 'source-dependency',
      dueAtMs: 30, createdAtMs: 30, summaryDelta: 0,
    });

    expect(store.status('garden')).toMatchObject({ readiness: 'CURRENT', backlogCount: 0 });
    expect(readModelStatus.status('garden')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
  });

  it('freezes Workshop list pagination to the first-page projection snapshot', async () => {
    const { cognition, workshop, maintenance } = await setup();
    await drainReadModels(maintenance);
    const snapshotHighRowId = workshop.snapshotHighRowId();

    cognition.insertOperation({
      operationId: 'operation-after-snapshot',
      operationKind: 'INTERPRETATION',
      triggerId: 'trigger-1',
      state: 'failed',
      inputDigest: 'later-input-digest',
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: 'MODEL_OUTPUT_INVALID',
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: 'MODEL_OUTPUT_INVALID',
      createdAtMs: 13,
      updatedAtMs: 13,
      terminalAtMs: 13,
    });
    workshop.applyOperations(['operation-after-snapshot'], 13);

    expect(workshop.list({
      limit: 10,
      cursor: null,
      snapshotHighRowId,
      states: [],
    }).map((row) => row.operationId)).toEqual(['operation-1']);
    expect(workshop.count({ snapshotHighRowId, states: [] })).toBe(1);
    expect(workshop.list({
      limit: 10,
      cursor: null,
      snapshotHighRowId: workshop.snapshotHighRowId(),
      states: ['failed'],
    }).map((row) => row.operationId)).toEqual(['operation-after-snapshot']);
    expect(workshop.count({
      snapshotHighRowId: workshop.snapshotHighRowId(),
      states: ['failed'],
    })).toBe(1);
  });

  it('keeps terminal projection failure distinct from an empty result', async () => {
    const { store, maintenance } = await setup();
    await drainReadModels(maintenance);
    store.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'missing-source',
      dueAtMs: 20,
      createdAtMs: 20,
      summaryDelta: 0,
    });
    const claim = maintenance.claimDue(20, 1)[0]!;
    maintenance.failClaim(claim, { errorCode: 'BROKEN_PROJECTION' });
    const retry = maintenance.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
    maintenance.failClaim(retry, { errorCode: 'BROKEN_PROJECTION' });
    const terminal = maintenance.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
    maintenance.failClaim(terminal, { errorCode: 'BROKEN_PROJECTION' });

    expect(store.status('sources')).toMatchObject({
      readiness: 'FAILED',
      backlogCount: 1,
      lastErrorCode: 'BROKEN_PROJECTION',
    });
  });

  it('terminates repeatedly expired projection claims at the retry boundary', async () => {
    const { database, store, maintenance } = await setup();
    await drainReadModels(maintenance);
    store.recordOwnerChange({
      space: 'sources', ownerKind: 'SOURCE', ownerObjectId: 'crashing-source',
      dueAtMs: 20, createdAtMs: 20,
      summaryDelta: 0,
    });

    let nowMs = 20;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claim = maintenance.claimDue(nowMs, 1)[0];
      expect(claim).toBeDefined();
      nowMs = claim!.leaseUntilMs + 1;
      expect(maintenance.recoverExpiredClaims(nowMs)).toBe(1);
      expect(database.get(
        `SELECT status, attempt_count FROM app_projection_work_receipts
         WHERE owner_object_id = 'crashing-source'`,
      )).toEqual({
        status: attempt === 3 ? 'failed' : 'pending',
        attempt_count: attempt,
      });
    }

    expect(maintenance.claimDue(Number.MAX_SAFE_INTEGER, 1)).toEqual([]);
    expect(store.status('sources')).toMatchObject({ readiness: 'FAILED', backlogCount: 1 });
  });

  it('does not advance a projection cursor across an unfinished lower watermark', async () => {
    const { store, maintenance } = await setup();
    await drainReadModels(maintenance);
    expect(store.status('sources').ownerWatermark).toBe(1);
    store.recordOwnerChange({
      space: 'sources', ownerKind: 'SOURCE', ownerObjectId: 'source-a', dueAtMs: 20, createdAtMs: 20,
      summaryDelta: 0,
    });
    store.recordOwnerChange({
      space: 'sources', ownerKind: 'SOURCE', ownerObjectId: 'source-b', dueAtMs: 20, createdAtMs: 20,
      summaryDelta: 0,
    });
    const singleReceiptLimits = { sources: 1, workshop: 1, hive: 1, garden: 1 } as const;
    const lower = store.claimDue(20, singleReceiptLimits, 1_000)!;
    const higher = store.claimDue(20, singleReceiptLimits, 1_000)!;
    store.completeBatch(higher, 21, () => undefined);

    expect(store.status('sources')).toMatchObject({ ownerWatermark: 1, backlogCount: 1 });
    store.completeBatch(lower, 22, () => undefined);
    expect(store.status('sources')).toMatchObject({ ownerWatermark: 3, backlogCount: 0 });
  });

  it('rebuilds nested folder paths after ancestor rename and delete-reparent', async () => {
    const { database, imported, sourceEvidence, sources, maintenance } = await setup();
    const root = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Root' });
    const child = sourceEvidence.createSourceFolder({ parentFolderId: root.folderId, displayName: 'Child' });
    sourceEvidence.organizeSource({
      sourceId: imported.sourceId,
      displayName: 'global.md',
      folderId: child.folderId,
      expectedOrganizationRevision: 1,
    });
    const drain = async () => {
      await drainReadModels(maintenance, Date.now() + 1_000);
    };
    await drain();
    expect(sources.row(imported.sourceId)?.folderPath).toBe('Root / Child');

    const renamed = sourceEvidence.updateSourceFolder({
      folderId: root.folderId,
      parentFolderId: null,
      displayName: 'Renamed',
      expectedFolderRevision: root.folderRevision,
    });
    await drain();
    expect(sources.row(imported.sourceId)?.folderPath).toBe('Renamed / Child');

    sourceEvidence.deleteSourceFolder({
      folderId: renamed.folderId,
      expectedFolderRevision: renamed.folderRevision,
    });
    await drain();
    expect(sources.row(imported.sourceId)?.folderPath).toBe('Child');
    expect(database.get(
      `SELECT count(*) AS count
       FROM app_source_metadata_fts AS lexical
       JOIN app_source_library_rows AS source ON source.rowid = lexical.rowid
       WHERE app_source_metadata_fts MATCH 'Child' AND source.source_id = ?`,
      imported.sourceId,
    )).toEqual({ count: 1 });
  });

  it('projects one Hive cognition without moving an unrelated persisted cell', async () => {
    const { imported, cognition, hive, maintenance } = await setup();
    await drainReadModels(maintenance);
    const original = hive.cell('cognition-1')!;
    const longUnicodeStatement = `${'a'.repeat(116)}😀😀😀😀😀`;

    cognition.insertTrigger({
      triggerId: 'trigger-0',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: imported.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test-v1',
      priority: 1,
      createdAtMs: 21,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    cognition.insertOperation({
      operationId: 'operation-0',
      operationKind: 'INTERPRETATION',
      triggerId: 'trigger-0',
      state: 'completed',
      inputDigest: 'input-digest-0',
      permissionSnapshot: null,
      interpretationRounds: 1,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: 'revision-0',
      failureCode: null,
      createdAtMs: 21,
      updatedAtMs: 22,
      terminalAtMs: 22,
    });
    cognition.insertCognitionWithFirstRevision({
      cognitionId: 'cognition-0',
      revisionId: 'revision-0',
      statement: longUnicodeStatement,
      type: 'UserDecision',
      applicability: {
        summary: 'Hive stability',
        activities: [],
        objects: [],
        toolsTechnologies: ['Sapilume'],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0,
      assertion: 'USER_CONFIRMED',
      createdByOperationId: 'operation-0',
      basisSpanRefs: [{
        evidenceSpanId: imported.evidenceSpanId,
        sourceRevisionId: imported.sourceRevisionId,
        sourceId: imported.sourceId,
        ordinal: 0,
      }],
      createdAtMs: 22,
    });
    await drainReadModels(maintenance);

    expect(hive.cell('cognition-0')).toMatchObject({
      title: `${'a'.repeat(116)}😀…`,
    });
    expect(hive.cell('cognition-1')).toMatchObject({
      axialQ: original.axialQ,
      axialR: original.axialR,
      cognitiveRevisionId: original.cognitiveRevisionId,
      layoutVersion: original.layoutVersion,
    });
  });

  it('keeps cell positions stable while accepted relations project independently', async () => {
    const { database, imported, cognition, hive, maintenance } = await setup();
    await drainReadModels(maintenance);
    const insertCognition = (cognitionId: string, revisionId: string) => {
      cognition.insertCognitionWithFirstRevision({
        cognitionId,
        revisionId,
        statement: cognitionId,
        type: 'WorldClaim',
        applicability: {
          summary: 'Hive relation layout',
          activities: [],
          objects: [],
          toolsTechnologies: ['Sapilume'],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0,
        assertion: 'AUTO_DERIVED',
        createdByOperationId: 'operation-1',
        basisSpanRefs: [{
          evidenceSpanId: imported.evidenceSpanId,
          sourceRevisionId: imported.sourceRevisionId,
          sourceId: imported.sourceId,
          ordinal: 0,
        }],
        createdAtMs: 30,
      });
    };
    insertCognition('z-hub', 'revision-hub');
    insertCognition('a-isolated', 'revision-isolated');
    insertCognition('m-leaf', 'revision-leaf');
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         explanation, result_cognition_id, result_revision_id, created_at_ms
       ) VALUES (
         'decision-layout', 'operation-1', NULL, 'ACCEPT', 'TEST_LAYOUT',
         NULL, 'z-hub', 'revision-hub', 30
       )`,
    );
    cognition.insertSemanticRelation({
      relationId: 'relation-layout',
      fromRevisionId: 'revision-hub',
      toRevisionId: 'revision-leaf',
      relation: 'RELATED',
      admissionDecisionId: 'decision-layout',
      createdByOperationId: 'operation-1',
      explanation: null,
      createdAtMs: 30,
    });
    expect(database.all(
      `SELECT owner_kind, COUNT(*) AS count
       FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND status = 'pending'
       GROUP BY owner_kind ORDER BY owner_kind`,
    )).toEqual([
      { owner_kind: 'COGNITION', count: 3 },
      { owner_kind: 'RELATION', count: 1 },
    ]);
    await drainReadModels(maintenance);

    const hub = hive.cell('z-hub')!;
    expect(database.all(
      `SELECT cognition_id FROM app_cognition_hive_cells
       WHERE cognition_id IN ('z-hub', 'a-isolated', 'm-leaf')
       ORDER BY position_seq`,
    )).toEqual([
      { cognition_id: 'z-hub' },
      { cognition_id: 'a-isolated' },
      { cognition_id: 'm-leaf' },
    ]);
    expect(database.get(
      `SELECT relation_id, cognition_id, related_cognition_id
       FROM app_cognition_hive_edges WHERE relation_id = 'relation-layout'`,
    )).toEqual({
      relation_id: 'relation-layout',
      cognition_id: 'z-hub',
      related_cognition_id: 'm-leaf',
    });

    cognition.insertRevisionSuccessor({
      revisionId: 'revision-hub-2',
      cognitionId: 'z-hub',
      revisionNo: 2,
      statement: 'updated hub',
      type: 'WorldClaim',
      applicability: {
        summary: 'Hive relation layout',
        activities: [],
        objects: [],
        toolsTechnologies: ['Sapilume'],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'revision-hub',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [{
        evidenceSpanId: imported.evidenceSpanId,
        sourceRevisionId: imported.sourceRevisionId,
        ordinal: 0,
      }],
      createdAtMs: 31,
    });
    expect(cognition.compareAndSwapHead('z-hub', 'revision-hub', 'revision-hub-2')).toBe(true);
    await drainReadModels(maintenance);
    expect(hive.cell('z-hub')).toMatchObject({ axialQ: hub.axialQ, axialR: hub.axialR });
    expect(database.get(
      `SELECT relation_id FROM app_cognition_hive_edges WHERE relation_id = 'relation-layout'`,
    )).toBeUndefined();
  });

  it('keeps the 600 external-endpoint budget separate from the 2,400 edge budget', async () => {
    const { database, hive } = await setup();
    const cells = Array.from({ length: 701 }, (_, index) => ({
      id: `dense-${index.toString().padStart(4, '0')}`,
      revision: `dense-revision-${index.toString().padStart(4, '0')}`,
      q: 1_000 + index,
      tileQ: Math.floor((1_000 + index) / 8),
      position: 10_000 + index,
    }));
    database.run(
      `INSERT INTO app_cognition_hive_cells (
         cognition_id, cognitive_revision_id, title, cognition_type,
         axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms, position_seq
       )
       SELECT json_extract(value, '$.id'), json_extract(value, '$.revision'),
              json_extract(value, '$.id'), 'WorldClaim', json_extract(value, '$.q'), 0,
              json_extract(value, '$.tileQ'), 0, 1, 1, json_extract(value, '$.position')
       FROM json_each(?)`,
      JSON.stringify(cells),
    );
    database.run(
      `INSERT INTO app_cognition_hive_edges (
         relation_id, cognition_id, related_cognition_id, relation_type
       )
       SELECT 'dense-relation-' || key,
              json_extract(value, '$.id'),
              json_extract(json_extract(?, '$[' || (CAST(key AS INTEGER) + 1) || ']'), '$.id'),
              'RELATED'
       FROM json_each(?) WHERE CAST(key AS INTEGER) < 700`,
      JSON.stringify(cells),
      JSON.stringify(cells),
    );

    const tile = hive.tile({
      minTileQ: 125, maxTileQ: 213, minTileR: 0, maxTileR: 0,
      limit: 1_200, edgeLimit: 2_400,
    });
    expect(tile.edges).toHaveLength(700);
    expect(tile.edgeWindow).toMatchObject({ hasMore: false, returnedCount: 700 });
  });

  it('chooses the same bounded relation window regardless of selected-cell input order', async () => {
    const { database } = await setup();
    const cells = ['a', 'b', 'x1', 'x2', 'x3', 'x4'];
    database.run(
      `INSERT INTO app_cognition_hive_cells (
         cognition_id, cognitive_revision_id, title, cognition_type,
         axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms, position_seq
       ) SELECT value, 'revision-' || value, value, 'WorldClaim', key, 0, 0, 0, 1, 1, 100 + key
         FROM json_each(?)`,
      JSON.stringify(cells),
    );
    database.run(
      `INSERT INTO app_cognition_hive_edges (
         relation_id, cognition_id, related_cognition_id, relation_type
       ) VALUES
         ('relation-10', 'a', 'x1', 'RELATED'),
         ('relation-30', 'a', 'x2', 'RELATED'),
         ('relation-20', 'b', 'x3', 'RELATED'),
         ('relation-40', 'b', 'x4', 'RELATED')`,
    );
    const relationIds = (selected: readonly string[]) => database.all<{ relation_id: string }>(
      HIVE_VIEWPORT_EDGES_SQL,
      JSON.stringify(selected),
      2,
      2,
      2,
    ).map((row) => row.relation_id);
    expect(relationIds(['a', 'b'])).toEqual(['relation-10', 'relation-20']);
    expect(relationIds(['b', 'a'])).toEqual(['relation-10', 'relation-20']);
  });

  it('fails a Hive projection instead of publishing an empty normalized title', async () => {
    const { database, hive } = await setup();
    database.run(
      `UPDATE cg_revisions SET statement = ' \n\t ' WHERE cognitive_revision_id = 'revision-1'`,
    );
    expect(() => hive.applyCognitions(['cognition-1'], 20)).toThrow('HIVE_CELL_TITLE_EMPTY');
  });
});
