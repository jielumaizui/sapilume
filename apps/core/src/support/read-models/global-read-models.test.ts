import { afterEach, describe, expect, it, vi } from 'vitest';
import { CognitionOrganizationStore } from '../../adapters/sqlite/cognition-organization-store.js';
import { SqliteCognitionQualityStore } from '../../adapters/sqlite/cognition-quality-store.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { CognitionQuality } from '../../modules/cognition/cognition-quality.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  canonicalDataUseScopeJson,
  type DataUseScope,
  dataUseGrantCovers,
  dataUseScopeAllAny,
  exactDataUseScope,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { createGlobalReadModelsTestHarness } from '../../test-support/global-read-models-test-support.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { DELIVERY_GRANT_EXISTS } from './garden-summary-read-model.js';
import { READ_MODEL_RECEIPT_BATCH_LIMITS, type ReadModelMaintenance } from './read-model-maintenance.js';
import { ReadModelStatusReader } from './read-model-status.js';
import { ReadModelStore } from './read-model-store.js';

const harness = createGlobalReadModelsTestHarness();
const { setup, drainReadModels } = harness;
afterEach(() => {
  vi.useRealTimers();
  harness.cleanup();
});

describe('global Support read models', () => {
  it('rejects a foreign-owner claim at the ReadModel maintenance boundary', async () => {
    const { database, maintenance } = await setup();
    const claim = maintenance.claimDue(20, 1)[0]!;
    const batch = (claim as typeof claim & { batch: { receipts: readonly unknown[] } }).batch;
    const foreign = { ...claim, ownerId: 'cognition-quality' };

    expect(() => maintenance.renewClaim(foreign, 2_000)).toThrow('not held by this owner');
    expect(() => maintenance.executeClaim(foreign, new AbortController().signal)).toThrow('not held by this owner');
    expect(() => maintenance.failClaim(foreign, { errorCode: 'FOREIGN_OWNER' })).toThrow('not held by this owner');
    expect(
      database.get(
        `SELECT COUNT(*) AS count
       FROM app_projection_work_receipts WHERE status='processing'`,
      ),
    ).toEqual({ count: batch.receipts.length });
    await maintenance.executeClaim(claim, new AbortController().signal);
  });

  it('recovers quality finding delivery through the durable production projection chain', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20);
    const { database, store, workshop, needsAttention, maintenance } = await setup();
    database.run(
      `UPDATE cg_revisions
       SET temporal_validity='EFFECTIVE_WINDOW', expires_at_ms=19
       WHERE cognitive_revision_id='revision-1'`,
    );
    const quality = new CognitionQuality({
      repository: new SqliteCognitionQualityStore(database, store),
      claimLeaseMs: 1_000,
    });
    for (let batch = 0; batch < 32; batch += 1) {
      const claim = quality.claimDue(20, 1)[0];
      if (claim === undefined) break;
      await quality.executeClaim(claim, new AbortController().signal);
    }

    expect(needsAttention.pageOpen().issues).toEqual([]);
    expect(workshop.listQualityFindings({ limit: 10, highSequence: 0, beforeSequence: 1, statuses: [] })).toEqual([]);
    await drainReadModels(maintenance, 20);
    expect(
      workshop.listQualityFindings({
        limit: 10,
        highSequence: workshop.qualityHighSequence(),
        beforeSequence: Number.MAX_SAFE_INTEGER,
        statuses: [],
      }),
    ).toEqual([expect.objectContaining({ findingKind: 'TEMPORAL_REVIEW', status: 'OPEN' })]);
    expect(needsAttention.pageOpen().issues).toEqual([expect.objectContaining({ code: 'COGNITION_QUALITY_FINDING' })]);
  });

  it('rolls back every quality projection and retries the same durable receipt after a crash', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20);
    const { database, store, workshop, needsAttention, maintenance } = await setup();
    await drainReadModels(maintenance, 20);
    database.run(
      `UPDATE cg_revisions
       SET temporal_validity='EFFECTIVE_WINDOW', expires_at_ms=19
       WHERE cognitive_revision_id='revision-1'`,
    );
    const quality = new CognitionQuality({
      repository: new SqliteCognitionQualityStore(database, store),
      claimLeaseMs: 1_000,
    });
    for (let batch = 0; batch < 32; batch += 1) {
      const qualityClaim = quality.claimDue(20, 1)[0];
      if (qualityClaim === undefined) break;
      await quality.executeClaim(qualityClaim, new AbortController().signal);
    }
    database.exec(
      `CREATE TRIGGER reject_quality_attention
       BEFORE INSERT ON app_needs_attention
       WHEN NEW.code='COGNITION_QUALITY_FINDING'
       BEGIN SELECT RAISE(ABORT, 'synthetic quality projection crash'); END`,
    );

    let projectionClaim: ReturnType<ReadModelMaintenance['claimDue']>[number] | undefined;
    for (let batch = 0; batch < 32; batch += 1) {
      const claim = maintenance.claimDue(20, 1)[0];
      if (claim === undefined) break;
      try {
        await maintenance.executeClaim(claim, new AbortController().signal);
      } catch (error) {
        expect(error).toEqual(
          expect.objectContaining({
            message: expect.stringContaining('synthetic quality projection crash'),
          }),
        );
        projectionClaim = claim;
        break;
      }
    }
    expect(projectionClaim).toBeDefined();
    expect(workshop.listQualityFindings({ limit: 10, highSequence: 0, beforeSequence: 1, statuses: [] })).toEqual([]);
    expect(needsAttention.pageOpen().issues).toEqual([]);
    expect(
      database.get<{ status: string }>(
        `SELECT status FROM app_projection_work_receipts
       WHERE owner_kind='QUALITY_FINDING'`,
      ),
    ).toEqual({ status: 'processing' });

    maintenance.failClaim(projectionClaim!, { errorCode: 'SYNTHETIC_PROJECTION_CRASH' });
    database.exec('DROP TRIGGER reject_quality_attention');
    const retry = maintenance.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
    await maintenance.executeClaim(retry, new AbortController().signal);

    expect(
      workshop.listQualityFindings({
        limit: 10,
        highSequence: workshop.qualityHighSequence(),
        beforeSequence: Number.MAX_SAFE_INTEGER,
        statuses: [],
      }),
    ).toEqual([expect.objectContaining({ findingKind: 'TEMPORAL_REVIEW', status: 'OPEN' })]);
    expect(needsAttention.pageOpen().issues).toEqual([expect.objectContaining({ code: 'COGNITION_QUALITY_FINDING' })]);
    expect(
      database.get<{ status: string }>(
        `SELECT status FROM app_projection_work_receipts
       WHERE owner_kind='QUALITY_FINDING'`,
      ),
    ).toEqual({ status: 'done' });
  });

  it('keeps every immutable quality version inside one stable Workshop timeline cut', async () => {
    const { database, workshop } = await setup();
    const findingKey = 'd'.repeat(64);
    const insert = (version: number, status: 'OPEN' | 'RESOLVED') =>
      database.run(
        `INSERT INTO cg_quality_finding_versions (
         finding_key, finding_version, finding_kind, object_kind, object_id,
         cognition_ids_json, status, active_from_ms, condition_digest, detail_json,
         evaluated_at_ms
       ) VALUES (?, ?, 'COVERAGE_GAP', 'COVERAGE_SEGMENT', 'timeline-gap',
                 '[]', ?, 0, ?, '{}', ?)`,
        findingKey,
        version,
        status,
        String(version).repeat(64),
        version,
      );
    insert(1, 'OPEN');
    insert(2, 'RESOLVED');
    workshop.applyQualityFindingVersions([`${findingKey}:1`, `${findingKey}:2`]);
    const highSequence = workshop.qualityHighSequence();
    const first = workshop.listQualityFindings({
      limit: 1,
      highSequence,
      beforeSequence: highSequence + 1,
      statuses: [],
    });
    expect(first).toEqual([expect.objectContaining({ findingVersion: 2, status: 'RESOLVED' })]);

    insert(3, 'OPEN');
    workshop.applyQualityFindingVersions([`${findingKey}:3`]);
    expect(
      workshop.listQualityFindings({
        limit: 10,
        highSequence,
        beforeSequence: first[0]!.projectionSequence,
        statuses: [],
      }),
    ).toEqual([expect.objectContaining({ findingVersion: 1, status: 'OPEN' })]);
  });

  it('promotes a due Hive freshness receipt without making future work current early', async () => {
    const { store, maintenance, hive } = await setup();
    await drainReadModels(maintenance, 20);
    store.recordOwnerChange({
      space: 'hive',
      ownerKind: 'COGNITION',
      ownerObjectId: 'cognition-1',
      dueAtMs: 100,
      createdAtMs: 20,
      summaryDelta: 0,
    });

    expect(store.status('hive', 99)).toMatchObject({ readiness: 'CURRENT', backlogCount: 0 });
    expect(store.status('hive', 100)).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    await drainReadModels(maintenance, 100);
    expect(store.status('hive', 100)).toMatchObject({ readiness: 'CURRENT', backlogCount: 0 });
    expect(hive.cell('cognition-1')).not.toBeNull();
  });

  it('records a six-figure owner batch atomically without an unbounded SQL payload', async () => {
    const { database, store, readModelStatus } = await setup();
    const batchSize = 150_001;
    const receiptIds = store.recordOwnerChanges(
      Array.from({ length: batchSize }, (_, index) => ({
        space: 'sources' as const,
        ownerKind: 'SOURCE',
        ownerObjectId: `source-batch-${index}`,
        dueAtMs: 20,
        createdAtMs: 20 + index,
        summaryDelta: 0,
      })),
    );

    expect(receiptIds).toHaveLength(batchSize);
    expect(new Set(receiptIds).size).toBe(batchSize);
    expect(
      database.get<{ count: number; maximum: number }>(
        `SELECT COUNT(*) AS count, MAX(owner_watermark) AS maximum
       FROM app_projection_work_receipts WHERE projection_kind = 'SOURCES'`,
      ),
    ).toEqual({ count: batchSize + 2, maximum: batchSize + 2 });
    expect(readModelStatus.status('sources')).toMatchObject({
      readiness: 'UPDATING',
      backlogCount: batchSize + 2,
    });
  });
  it('holds one projection batch at a time while a runner quantum drains the owner', async () => {
    const { database, store, maintenance } = await setup();
    await drainReadModels(maintenance, 20);
    store.recordOwnerChanges(
      Array.from({ length: 800 }, (_, index) => ({
        space: 'sources' as const,
        ownerKind: 'SOURCE',
        ownerObjectId: `bounded-source-${index}`,
        dueAtMs: 20,
        createdAtMs: 20,
        summaryDelta: 0,
      })),
    );

    store.recordOwnerChange({
      space: 'workshop',
      ownerKind: 'OPERATION',
      ownerObjectId: 'bounded-operation',
      dueAtMs: 20,
      createdAtMs: 20,
      summaryDelta: 0,
    });

    for (let quantum = 0; quantum < 4; quantum += 1) {
      const claims = maintenance.claimDue(20, 4);
      expect(claims).toHaveLength(1);
      const claim = claims[0]!;
      const batch = (claim as typeof claim & { batch: { receipts: Array<{ space: keyof typeof READ_MODEL_RECEIPT_BATCH_LIMITS }> } }).batch;
      const space = batch.receipts[0]!.space;
      expect(batch.receipts.every((receipt) => receipt.space === space)).toBe(true);
      expect(batch.receipts.length).toBeLessThanOrEqual(READ_MODEL_RECEIPT_BATCH_LIMITS[space]);
      expect(
        database.get(
          `SELECT COUNT(*) AS count
         FROM app_projection_work_receipts WHERE status = 'processing'`,
        ),
      ).toEqual({ count: batch.receipts.length });
      await maintenance.executeClaim(claim, new AbortController().signal);
      expect(database.get(`SELECT COUNT(*) AS count FROM app_projection_work_receipts WHERE status = 'processing'`)).toEqual({ count: 0 });
    }
  });
  it('projects all four global surfaces from owner identities without request-side writes', async () => {
    const { database, imported, store, sources, workshop, hive, garden, maintenance } = await setup();
    expect(store.status('sources')).toMatchObject({ readiness: 'UPDATING', backlogCount: 2 });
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
    expect(
      sources.count({
        sourceKind: 'FILE',
        coverageState: 'PROCESSED',
        folderId: null,
        originAgentId: null,
        receivedAfterMs: 10,
        receivedBeforeMs: 11,
      }),
    ).toBe(1);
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
      { space: 'sources' as const, ownerObjectId: imported.sourceId, ownerWatermark: 2 },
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
    expect(database.get<{ changes: number }>('SELECT total_changes() AS changes')!.changes).toBe(beforeReads);
  });

  it('reprojects Sources after a real operation is created and completed without duplicate terminal deltas', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20);
    const { database, cognition, sourceEvidence, store, sources, maintenance } = await setup();
    await drainReadModels(maintenance, 20);
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'operation-source-complete-import',
      fileOriginId: 'operation-source-complete-origin',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'operation-source-complete.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from('operation source complete'),
      target: null,
      receivedAtMs: 30,
    });
    await drainReadModels(maintenance, 30);
    expect(sources.row(imported.sourceId)).toMatchObject({ referencedOperationCount: 0, coverageState: 'WAITING' });
    const initialStatus = store.status('sources');

    cognition.insertTrigger({
      triggerId: 'operation-source-complete-trigger',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: imported.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test-v1',
      priority: 1,
      createdAtMs: 40,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    cognition.insertOperation({
      operationId: 'operation-source-complete-operation',
      operationKind: 'INTERPRETATION',
      triggerId: 'operation-source-complete-trigger',
      state: 'applying',
      inputDigest: 'operation-source-complete-input',
      permissionSnapshot: null,
      interpretationRounds: 1,
      retryCount: 0,
      nextRunAtMs: 40,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: 'operation-source-complete-claim',
      claimedAtMs: 40,
      leaseUntilMs: 1_040,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: 40,
      updatedAtMs: 40,
      terminalAtMs: null,
    });
    expect(store.status('sources')).toMatchObject({
      readiness: 'UPDATING',
      latestWrittenOwnerWatermark: initialStatus.latestWrittenOwnerWatermark + 1,
      displayCacheGeneration: initialStatus.displayCacheGeneration + 1,
    });
    await drainReadModels(maintenance, 40);
    expect(sources.row(imported.sourceId)).toMatchObject({ referencedOperationCount: 1, coverageState: 'WAITING' });
    expect(database.get<{ row_updated_at_ms: number }>('SELECT row_updated_at_ms FROM app_source_library_rows WHERE source_id=?', imported.sourceId)).toEqual({
      row_updated_at_ms: 40,
    });

    vi.setSystemTime(50);
    expect(
      cognition.transitionOperation('operation-source-complete-operation', 'operation-source-complete-claim', {
        state: 'completed',
        terminalAtMs: 50,
        releaseClaim: true,
      }),
    ).toBe(true);
    const transitionStatus = store.status('sources');
    expect(transitionStatus).toMatchObject({
      readiness: 'UPDATING',
      latestWrittenOwnerWatermark: initialStatus.latestWrittenOwnerWatermark + 2,
      displayCacheGeneration: initialStatus.displayCacheGeneration + 2,
    });
    await drainReadModels(maintenance, 60);
    expect(sources.row(imported.sourceId)).toMatchObject({ referencedOperationCount: 1, coverageState: 'PROCESSED' });
    expect(database.get<{ row_updated_at_ms: number }>('SELECT row_updated_at_ms FROM app_source_library_rows WHERE source_id=?', imported.sourceId)).toEqual({
      row_updated_at_ms: 60,
    });

    expect(
      cognition.transitionOperation('operation-source-complete-operation', 'operation-source-complete-claim', {
        state: 'completed',
        terminalAtMs: 50,
        releaseClaim: true,
      }),
    ).toBe(false);
    expect(store.status('sources')).toEqual({
      ...transitionStatus,
      ownerWatermark: transitionStatus.latestWrittenOwnerWatermark,
      readiness: 'CURRENT',
      backlogCount: 0,
    });
  });

  it('reprojects Sources after a real operation fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20);
    const { cognition, sourceEvidence, store, sources, maintenance } = await setup();
    await drainReadModels(maintenance, 20);
    const imported = await commitFileFixture(sourceEvidence, {
      importRequestId: 'operation-source-failed-import',
      fileOriginId: 'operation-source-failed-origin',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'operation-source-failed.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from('operation source failed'),
      target: null,
      receivedAtMs: 30,
    });
    await drainReadModels(maintenance, 30);
    cognition.insertTrigger({
      triggerId: 'operation-source-failed-trigger',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: imported.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test-v1',
      priority: 1,
      createdAtMs: 40,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    cognition.insertOperation({
      operationId: 'operation-source-failed-operation',
      operationKind: 'INTERPRETATION',
      triggerId: 'operation-source-failed-trigger',
      state: 'applying',
      inputDigest: 'operation-source-failed-input',
      permissionSnapshot: null,
      interpretationRounds: 1,
      retryCount: 0,
      nextRunAtMs: 40,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: 'operation-source-failed-claim',
      claimedAtMs: 40,
      leaseUntilMs: 1_040,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: 40,
      updatedAtMs: 40,
      terminalAtMs: null,
    });
    await drainReadModels(maintenance, 40);
    vi.setSystemTime(50);
    expect(
      cognition.transitionOperation('operation-source-failed-operation', 'operation-source-failed-claim', {
        state: 'failed',
        failureCode: 'MODEL_OUTPUT_INVALID',
        terminalAtMs: 50,
        releaseClaim: true,
      }),
    ).toBe(true);
    expect(store.status('sources')).toMatchObject({ readiness: 'UPDATING', backlogCount: 1 });
    await drainReadModels(maintenance, 60);
    expect(sources.row(imported.sourceId)).toMatchObject({ referencedOperationCount: 1, coverageState: 'FAILED' });
  });

  it('rolls back operation creation when its Sources projection receipt cannot commit', async () => {
    const { database, cognition, imported, maintenance } = await setup();
    await drainReadModels(maintenance);
    cognition.insertTrigger({
      triggerId: 'operation-source-rollback-trigger',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: imported.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test-v1',
      priority: 1,
      createdAtMs: 40,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    const receiptsBefore = database.get<{ count: number }>('SELECT COUNT(*) AS count FROM app_projection_work_receipts')!.count;
    database.exec(
      `CREATE TRIGGER reject_operation_source_receipt
       BEFORE INSERT ON app_projection_work_receipts
       WHEN NEW.projection_kind='SOURCES' AND NEW.owner_object_id='${imported.sourceId}'
       BEGIN SELECT RAISE(ABORT, 'synthetic Sources receipt failure'); END`,
    );

    expect(() =>
      cognition.insertOperation({
        operationId: 'operation-source-rollback-operation',
        operationKind: 'INTERPRETATION',
        triggerId: 'operation-source-rollback-trigger',
        state: 'received',
        inputDigest: 'operation-source-rollback-input',
        permissionSnapshot: null,
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: 40,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: 40,
        updatedAtMs: 40,
        terminalAtMs: null,
      }),
    ).toThrow('synthetic Sources receipt failure');
    expect(cognition.getOperation('operation-source-rollback-operation')).toBeNull();
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM app_projection_work_receipts')).toEqual({ count: receiptsBefore });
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
      scope.agent.mode === 'EXACT' && dataUseGrantCovers('CONTEXT_DELIVERY', scope, exactDataUseScope({ agent: scope.agent.value }));
    const shapes: ReadonlyArray<readonly [string, DataUseScope]> = [
      ['one exact Agent', exactDataUseScope({ agent: 'agent-1' })],
      ['another exact Agent', exactDataUseScope({ agent: 'agent-2' })],
      ['all-ANY scope never names a receiver', dataUseScopeAllAny()],
      ['Agent plus exact Source', exactDataUseScope({ agent: 'agent-1', source: 'source-1' })],
      ['Agent plus exact operation', exactDataUseScope({ agent: 'agent-1', operation: 'op-1' })],
      [
        'Agent plus exact model profile triple',
        exactDataUseScope({
          agent: 'agent-1',
          processingLocation: 'REMOTE',
          provider: 'provider-1',
          profileGeneration: 1,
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
      const sqlSaysDeliverable =
        database.get<{ n: number }>(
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
        summary: 'Garden timing',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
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
      basisSpanRefs: [
        {
          evidenceSpanId: imported.evidenceSpanId,
          sourceRevisionId: imported.sourceRevisionId,
          sourceId: imported.sourceId,
          ordinal: 0,
        },
      ],
      createdAtMs: nowMs,
    });
    expect(
      database.get(
        `SELECT count(*) AS count FROM app_projection_work_receipts
       WHERE projection_kind = 'GARDEN' AND status = 'scheduled'`,
      ),
    ).toEqual({ count: 2 });

    await drainReadModels(maintenance, nowMs + 100);
    expect(garden.read().deliverableInfluences).toBe(1);
    expect(store.status('garden', nowMs + 100)).toMatchObject({
      readiness: 'CURRENT',
      backlogCount: 0,
    });
    const beforeEffectiveCacheGeneration = store.status('garden', nowMs + 100).displayCacheGeneration;
    expect(store.status('garden', nowMs + 1_000)).toMatchObject({
      readiness: 'UPDATING',
      backlogCount: 1,
    });
    await drainReadModels(maintenance, nowMs + 1_000);
    expect(garden.read().deliverableInfluences).toBe(2);
    expect(store.status('garden', nowMs + 1_000)).toMatchObject({
      readiness: 'CURRENT',
      backlogCount: 0,
    });
    const effectiveCacheGeneration = store.status('garden', nowMs + 1_000).displayCacheGeneration;
    expect(effectiveCacheGeneration).toBeGreaterThan(beforeEffectiveCacheGeneration);
    expect(store.status('garden', nowMs + 2_000)).toMatchObject({
      readiness: 'UPDATING',
      backlogCount: 1,
    });
    await drainReadModels(maintenance, nowMs + 2_000);
    expect(garden.read().deliverableInfluences).toBe(1);
    expect(store.status('garden', nowMs + 2_000)).toMatchObject({
      readiness: 'CURRENT',
      backlogCount: 0,
    });
    expect(store.status('garden', nowMs + 2_000).displayCacheGeneration).toBeGreaterThan(effectiveCacheGeneration);

    const organization = new CognitionOrganizationStore(database, store);
    database.transaction(() =>
      organization.setDeliveryException({
        cognitionId: 'cognition-1',
        agentRegistrationId: 'agent-1',
        decision: 'DENY',
        authorizedByUserId: 'user-1',
        nowMs: nowMs + 2_001,
      }),
    );
    await drainReadModels(maintenance, nowMs + 2_001);
    expect(garden.read().deliverableInfluences).toBe(0);
  });

  it('updates the Garden source count from the single Sources receipt delta', async () => {
    const { database, imported, sourceEvidence, garden, maintenance } = await setup();
    await drainReadModels(maintenance);
    expect(garden.read().allowedSources).toBe(1);
    expect(
      database.get(
        `SELECT count(*) AS count
       FROM app_source_metadata_fts AS lexical
       JOIN app_source_library_rows AS source ON source.rowid = lexical.rowid
       WHERE source.source_id = ?`,
        imported.sourceId,
      ),
    ).toEqual({ count: 1 });

    expect(sourceEvidence.markSourceDeletePending(imported.sourceId, 1)).toMatchObject({
      sourceGeneration: 2,
    });
    await drainReadModels(maintenance);
    expect(garden.read().allowedSources).toBe(0);

    sourceEvidence.removeSourceContent(imported.sourceId, 2);
    await drainReadModels(maintenance);
    expect(garden.read().allowedSources).toBe(0);
    expect(
      database.all(
        `SELECT summary_delta FROM app_projection_work_receipts
       WHERE projection_kind = 'SOURCES' ORDER BY owner_watermark`,
      ),
    ).toEqual([{ summary_delta: 1 }, { summary_delta: 0 }, { summary_delta: -1 }, { summary_delta: 0 }]);
  });

  it('composes cache descriptors from Support and live DataLifecycle generations', async () => {
    const { database, store, readModelStatus } = await setup();
    expect(readModelStatus.status('sources')).toMatchObject({
      displayCacheGeneration: 3,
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
    expect(readModelStatus.status('garden').displayCacheGeneration).toBe(gardenCacheGeneration + 1);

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
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'source-dependency',
      dueAtMs: 30,
      createdAtMs: 30,
      summaryDelta: 0,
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

    expect(
      workshop
        .list({
          limit: 10,
          cursor: null,
          snapshotHighRowId,
          states: [],
        })
        .map((row) => row.operationId),
    ).toEqual(['operation-1']);
    expect(workshop.count({ snapshotHighRowId, states: [] })).toBe(1);
    expect(
      workshop
        .list({
          limit: 10,
          cursor: null,
          snapshotHighRowId: workshop.snapshotHighRowId(),
          states: ['failed'],
        })
        .map((row) => row.operationId),
    ).toEqual(['operation-after-snapshot']);
    expect(
      workshop.count({
        snapshotHighRowId: workshop.snapshotHighRowId(),
        states: ['failed'],
      }),
    ).toBe(1);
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
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'crashing-source',
      dueAtMs: 20,
      createdAtMs: 20,
      summaryDelta: 0,
    });

    let nowMs = 20;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claim = maintenance.claimDue(nowMs, 1)[0];
      expect(claim).toBeDefined();
      nowMs = claim!.leaseUntilMs + 1;
      expect(maintenance.recoverExpiredClaims(nowMs)).toBe(1);
      expect(
        database.get(
          `SELECT status, attempt_count FROM app_projection_work_receipts
         WHERE owner_object_id = 'crashing-source'`,
        ),
      ).toEqual({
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
    expect(store.status('sources').ownerWatermark).toBe(2);
    store.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'source-a',
      dueAtMs: 20,
      createdAtMs: 20,
      summaryDelta: 0,
    });
    store.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: 'source-b',
      dueAtMs: 20,
      createdAtMs: 20,
      summaryDelta: 0,
    });
    const singleReceiptLimits = { sources: 1, workshop: 1, hive: 1, garden: 1 } as const;
    const lower = store.claimDue(20, singleReceiptLimits, 1_000)!;
    const higher = store.claimDue(20, singleReceiptLimits, 1_000)!;
    store.completeBatch(higher, 21, () => undefined);

    expect(store.status('sources')).toMatchObject({ ownerWatermark: 2, backlogCount: 1 });
    store.completeBatch(lower, 22, () => undefined);
    expect(store.status('sources')).toMatchObject({ ownerWatermark: 4, backlogCount: 0 });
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
    expect(
      database.get(
        `SELECT count(*) AS count
       FROM app_source_metadata_fts AS lexical
       JOIN app_source_library_rows AS source ON source.rowid = lexical.rowid
       WHERE app_source_metadata_fts MATCH 'Child' AND source.source_id = ?`,
        imported.sourceId,
      ),
    ).toEqual({ count: 1 });
  });
});
