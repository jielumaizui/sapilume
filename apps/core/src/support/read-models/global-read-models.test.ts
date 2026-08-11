import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteCognitionRepository } from '../../adapters/sqlite/cognition-repository.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { CognitionHiveReadModel } from './cognition-hive-read-model.js';
import { CognitionWorkshopReadModel } from './cognition-workshop-read-model.js';
import { ReadModelMaintenance } from './read-model-maintenance.js';
import { ReadModelStore } from './read-model-store.js';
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
    originalSha256: `sha256:${createHash('sha256').update('global knowledge').digest('hex')}`,
    canonicalSha256: `sha256:${createHash('sha256').update('global knowledge').digest('hex')}`,
    canonicalBytes: Buffer.from('global knowledge'),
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
  const hive = new CognitionHiveReadModel(database, store);
  const maintenance = new ReadModelMaintenance({
    store,
    sources,
    workshop,
    hive,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  return { database, imported, cognition, sourceEvidence, store, sources, workshop, hive, maintenance };
}

describe('global Support read models', () => {
  it('records a six-figure owner batch atomically without an unbounded SQL payload', async () => {
    const { database, store } = await setup();
    const batchSize = 150_001;
    const receiptIds = store.recordOwnerChanges(Array.from({ length: batchSize }, (_, index) => ({
      space: 'sources' as const,
      ownerKind: 'SOURCE',
      ownerObjectId: `source-batch-${index}`,
      dueAtMs: 20,
      createdAtMs: 20 + index,
    })));

    expect(receiptIds).toHaveLength(batchSize);
    expect(new Set(receiptIds).size).toBe(batchSize);
    expect(database.get<{ count: number; maximum: number }>(
      `SELECT COUNT(*) AS count, MAX(owner_watermark) AS maximum
       FROM app_projection_work_receipts WHERE projection_kind = 'SOURCES'`,
    )).toEqual({ count: batchSize + 1, maximum: batchSize + 1 });
    expect(store.status('sources')).toMatchObject({
      readiness: 'UPDATING',
      backlogCount: batchSize + 1,
    });
  });

  it('projects all three global surfaces from owner identities without request-side writes', async () => {
    const { database, imported, store, sources, workshop, hive, maintenance } = await setup();
    expect(store.status('sources')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    expect(store.status('workshop')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    expect(store.status('hive')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });

    const claims = maintenance.claimDue(Date.now() + 1_000, 10);
    expect(claims).toHaveLength(3);
    expect(new Set(claims.map((claim) => claim.workId)).size).toBe(3);
    for (const claim of claims) await maintenance.executeClaim(claim, new AbortController().signal);

    expect(sources.row(imported.sourceId)).toMatchObject({
      sourceId: imported.sourceId,
      sourceKind: 'FILE',
      displayName: 'global.md',
      evidenceSpanCount: 1,
      referencedOperationCount: 1,
      coverageState: 'PROCESSED',
    });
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
    for (const receipt of [
      { space: 'sources' as const, ownerObjectId: imported.sourceId, ownerWatermark: 1 },
      { space: 'workshop' as const, ownerObjectId: 'operation-1', ownerWatermark: 1 },
      { space: 'hive' as const, ownerObjectId: 'cognition-1', ownerWatermark: 1 },
    ]) {
      expect(store.status(receipt.space)).toMatchObject({
        ownerWatermark: receipt.ownerWatermark,
        readiness: 'CURRENT',
        backlogCount: 0,
        lastErrorCode: null,
      });
      expect(store.receiptChanges(receipt.space, 0)).toMatchObject({
        watermark: receipt.ownerWatermark,
        changes: [{ entityId: receipt.ownerObjectId, kind: 'upsert' }],
      });
    }

    const beforeReads = database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes;
    store.status('sources');
    sources.list({ limit: 10, cursor: null, sourceKind: null, coverageState: null, folderId: null });
    workshop.list({
      limit: 10,
      cursor: null,
      snapshotHighRowId: workshop.snapshotHighRowId(),
      states: [],
    });
    hive.list({ limit: 10, cursor: null, cognitionType: null });
    hive.tile({ minTileQ: -1, maxTileQ: 1, minTileR: -1, maxTileR: 1, limit: 10 });
    store.receiptChanges('hive', 0);
    expect(database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes)
      .toBe(beforeReads);
  });

  it('freezes Workshop list pagination to the first-page projection snapshot', async () => {
    const { cognition, workshop, maintenance } = await setup();
    for (const claim of maintenance.claimDue(Number.MAX_SAFE_INTEGER, 100)) {
      await maintenance.executeClaim(claim, new AbortController().signal);
    }
    const snapshotHighRowId = workshop.snapshotHighRowId();

    cognition.insertOperation({
      operationId: 'operation-after-snapshot',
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
    workshop.applyOperation('operation-after-snapshot', 13);

    expect(workshop.list({
      limit: 10,
      cursor: null,
      snapshotHighRowId,
      states: [],
    }).map((row) => row.operationId)).toEqual(['operation-1']);
    expect(workshop.list({
      limit: 10,
      cursor: null,
      snapshotHighRowId: workshop.snapshotHighRowId(),
      states: ['failed'],
    }).map((row) => row.operationId)).toEqual(['operation-after-snapshot']);
  });

  it('keeps terminal projection failure distinct from an empty result', async () => {
    const { store, maintenance } = await setup();
    for (const ownerClaim of maintenance.claimDue(Number.MAX_SAFE_INTEGER, 100)) {
      await maintenance.executeClaim(ownerClaim, new AbortController().signal);
    }
    store.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'missing-source',
      dueAtMs: 20,
      createdAtMs: 20,
    });
    const claim = maintenance.claimDue(20, 1)[0]!;
    maintenance.failClaim(claim, { errorCode: 'BROKEN_PROJECTION' });
    const retry = maintenance.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
    maintenance.failClaim(retry, { errorCode: 'BROKEN_PROJECTION' });
    const terminal = maintenance.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
    maintenance.failClaim(terminal, { errorCode: 'BROKEN_PROJECTION' });

    expect(store.status('sources')).toMatchObject({
      readiness: 'FAILED',
      backlogCount: 0,
      lastErrorCode: 'BROKEN_PROJECTION',
    });
  });

  it('does not advance a projection cursor across an unfinished lower watermark', async () => {
    const { store, maintenance } = await setup();
    for (const claim of maintenance.claimDue(Number.MAX_SAFE_INTEGER, 100)) {
      await maintenance.executeClaim(claim, new AbortController().signal);
    }
    expect(store.status('sources').ownerWatermark).toBe(1);
    store.recordOwnerChange({
      space: 'sources', ownerKind: 'SOURCE', ownerObjectId: 'source-a', dueAtMs: 20, createdAtMs: 20,
    });
    store.recordOwnerChange({
      space: 'sources', ownerKind: 'SOURCE', ownerObjectId: 'source-b', dueAtMs: 20, createdAtMs: 20,
    });
    const [lower, higher] = store.claimDue(20, 2, 1_000);
    store.completeClaimWithProjection(higher!, 21, () => [
      { entityId: 'source-b', kind: 'upsert' },
    ]);

    expect(store.status('sources')).toMatchObject({ ownerWatermark: 1, backlogCount: 1 });
    expect(store.receiptChanges('sources', 1)).toEqual({ watermark: 1, changes: [] });

    store.completeClaimWithProjection(lower!, 22, () => [
      { entityId: 'source-a', kind: 'upsert' },
    ]);
    expect(store.status('sources')).toMatchObject({ ownerWatermark: 3, backlogCount: 0 });
    expect(store.receiptChanges('sources', 1)).toEqual({
      watermark: 3,
      changes: [
        { entityId: 'source-a', kind: 'upsert' },
        { entityId: 'source-b', kind: 'upsert' },
      ],
    });
  });

  it('rebuilds nested folder paths after ancestor rename and delete-reparent', async () => {
    const { imported, sourceEvidence, sources, maintenance } = await setup();
    const root = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Root' });
    const child = sourceEvidence.createSourceFolder({ parentFolderId: root.folderId, displayName: 'Child' });
    sourceEvidence.organizeSource({
      sourceId: imported.sourceId,
      displayName: 'global.md',
      folderId: child.folderId,
      expectedOrganizationRevision: 1,
    });
    const drain = async () => {
      for (const claim of maintenance.claimDue(Date.now() + 1_000, 100)) {
        await maintenance.executeClaim(claim, new AbortController().signal);
      }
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
  });

  it('projects one Hive cognition without moving an unrelated persisted cell', async () => {
    const { imported, cognition, hive, maintenance } = await setup();
    for (const ownerClaim of maintenance.claimDue(Number.MAX_SAFE_INTEGER, 100)) {
      await maintenance.executeClaim(ownerClaim, new AbortController().signal);
    }
    const original = hive.cell('cognition-1')!;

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
      statement: 'A lexically earlier cognition must not reorder the existing Hive.',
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
    for (const ownerClaim of maintenance.claimDue(Number.MAX_SAFE_INTEGER, 100)) {
      await maintenance.executeClaim(ownerClaim, new AbortController().signal);
    }

    expect(hive.cell('cognition-0')).not.toBeNull();
    expect(hive.cell('cognition-1')).toMatchObject({
      axialQ: original.axialQ,
      axialR: original.axialR,
      cognitiveRevisionId: original.cognitiveRevisionId,
      layoutVersion: original.layoutVersion,
    });
  });
});
