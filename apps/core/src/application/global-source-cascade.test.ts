import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { CognitionOrganizationStore } from '../adapters/sqlite/cognition-organization-store.js';
import { CognitionWorkshopStore } from '../adapters/sqlite/cognition-workshop-store.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { Cognition } from '../modules/cognition/cognition.js';
import { CognitionConfiguration } from '../modules/cognition/cognition-configuration.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { DataLifecycle, SourceDeletionTargetUnknown } from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ActivityLog } from '../support/activity-log.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { commitFileFixture } from '../test-support/source-evidence-fixture.js';
import { SourceDeletionCommandCoordinator, SourceDeletionPreviewInvalid } from './source-deletion-command.js';

const databases: SqliteDatabase[] = [];
const directories: string[] = [];

function headSetDigest(heads: ReadonlyArray<readonly [string, string]>): string {
  const hash = createHash('sha256');
  for (const head of [...heads].sort(
    ([leftCognition, leftRevision], [rightCognition, rightRevision]) =>
      Buffer.compare(Buffer.from(leftCognition), Buffer.from(rightCognition)) || Buffer.compare(Buffer.from(leftRevision), Buffer.from(rightRevision)),
  )) {
    for (const value of head) {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.byteLength);
      hash.update(length).update(bytes);
    }
  }
  return hash.digest('hex');
}

afterEach(() => {
  productionResourceCleanupPolicy.run('source cascade fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()!.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

it('maps short quotes, rejects preview drift, then atomically retracts the exact exclusive set', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-source-cascade-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const readModels = new ReadModelStore(database);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, readModels));
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, readModels), dataLifecycle);
  const imported = await commitFileFixture(sourceEvidence, {
    importRequestId: 'import-1',
    fileOriginId: 'origin-1',
    userId: 'user-1',
    mode: 'IMPORT_ONLY',
    displayName: 'cascade.txt',
    permissionGeneration: 1,
    originalBytes: Buffer.from('exclusive evidence'),
    target: null,
    receivedAtMs: 1,
  });
  const repository = new SqliteCognitionRepository(database, readModels);
  repository.insertTrigger({
    triggerId: 'seed-trigger',
    kind: 'EXPLICIT_COMMAND',
    sourceRevisionId: imported.sourceRevisionId,
    observedDeletionGeneration: 0,
    processorVersion: 'test-v1',
    priority: 1,
    createdAtMs: 2,
    requestIdFingerprint: null,
  });
  repository.insertOperation({
    operationId: 'seed-operation',
    operationKind: 'INTERPRETATION',
    triggerId: 'seed-trigger',
    state: 'completed',
    inputDigest: 'seed',
    permissionSnapshot: null,
    interpretationRounds: 0,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: null,
    claimedAtMs: null,
    leaseUntilMs: null,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: 2,
    updatedAtMs: 2,
    terminalAtMs: 2,
  });
  const insertCognition = (suffix: string, sources = [imported]) =>
    repository.insertCognitionWithFirstRevision({
      cognitionId: `cognition-${suffix}`,
      revisionId: `revision-${suffix}`,
      statement: `exclusive cognition ${suffix}`,
      type: 'WorldClaim',
      applicability: {
        summary: 'test',
        activities: [],
        objects: [],
        toolsTechnologies: [],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'seed-operation',
      basisSpanRefs: sources.map((source, ordinal) => ({
        sourceId: source.sourceId,
        sourceRevisionId: source.sourceRevisionId,
        evidenceSpanId: source.evidenceSpanId,
        ordinal,
      })),
      createdAtMs: 2,
    });
  insertCognition('one');
  const lexicalStore = new SqliteCognitionLexicalStore(database);
  const cognition = new Cognition({
    repository,
    organizationRepository: new CognitionOrganizationStore(database, readModels),
    workshopRepository: new CognitionWorkshopStore(database, repository),
    canonicalDirectSignalCount: () => 0,
    sourceEvidence,
    dataLifecycle,
    modelResolver: async (_snapshot) => null,
    policy: { snapshot: () => null, frozen: () => null, prepared: () => undefined },
    configuration: new CognitionConfiguration(new SqliteConfigurationRepository(database)),
    distillation: new DistillationConfiguration({ configurationStore: null, activeModelBudgets: () => null }),
    relationCandidates: { relationCandidates: () => [] },
    lexicalReceipts: lexicalStore,
    userId: () => 'user-1',
    judgmentStandardFormation: () => ({ p5Enabled: false, judgmentStandardFormationEnabled: false }),
    evidenceWaitMaxMs: () => 30_000,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  const shortQuote = cognition.submit({
    kind: 'DISTILL',
    channel: 'BROWSER',
    commandText: 'distill this quote',
    callerIdempotencyKey: 'short-quote',
    agentRegistrationId: null,
    targetHint: { kind: 'EXACT_QUOTE', quote: '短' },
  });
  const shortQuoteClaim = cognition.claimDue(Date.now() + 1_000, 1)[0]!;
  await cognition.executeClaim(shortQuoteClaim, new AbortController().signal);
  expect(cognition.commandView(shortQuote.operationId)).toMatchObject({
    state: 'needs_target',
    finalResult: 'NEEDS_TARGET',
    finalDetailCode: 'TARGET_QUOTE_TOO_SHORT',
  });
  dataLifecycle.attachSourceDeletion({
    participants: [sourceEvidence],
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  const activitySupport = {
    transaction: <T>(operation: () => T) => database.transaction(operation),
    activityLog: new ActivityLog(database),
    needsAttention: new NeedsAttention(database),
  };
  const coordinator = new SourceDeletionCommandCoordinator({
    transact: <T>(operation: () => T) => database.transaction(operation),
    dataLifecycle,
    cognition,
    sourceEvidence,
    activitySupport,
  });

  const keepBytes = Buffer.from('keep cognition evidence');
  const keptSource = await commitFileFixture(sourceEvidence, {
    importRequestId: 'import-keep',
    fileOriginId: 'origin-keep',
    userId: 'user-1',
    mode: 'IMPORT_ONLY',
    displayName: 'keep.txt',
    permissionGeneration: 1,
    originalBytes: keepBytes,
    target: null,
    receivedAtMs: 3,
  });
  insertCognition('kept', [keptSource]);
  const keptHead = repository.getCurrentHead('cognition-kept')!;
  const keptWatermark = (await cognition.exclusiveSourceDeletionSnapshot(keptSource.sourceId))!.watermark;
  expect(coordinator.request({ sourceId: keptSource.sourceId, expectedSourceGeneration: 1 }).completed).toBe(true);
  expect(repository.getCurrentHead('cognition-kept')).toEqual(keptHead);
  expect((await cognition.exclusiveSourceDeletionSnapshot(keptSource.sourceId))!.watermark).toBe(keptWatermark);
  expect(sourceEvidence.findSourceDeletionTarget(keptSource.sourceId)).toBeNull();
  expect(() => coordinator.request({ sourceId: keptSource.sourceId, expectedSourceGeneration: 2 })).toThrow(SourceDeletionTargetUnknown);

  const sharedBytes = Buffer.from('shared basis evidence');
  const sharedSource = await commitFileFixture(sourceEvidence, {
    importRequestId: 'import-shared',
    fileOriginId: 'origin-shared',
    userId: 'user-1',
    mode: 'IMPORT_ONLY',
    displayName: 'shared.txt',
    permissionGeneration: 1,
    originalBytes: sharedBytes,
    target: null,
    receivedAtMs: 4,
  });
  insertCognition('mixed', [imported, sharedSource]);
  insertCognition('comment-only', [sharedSource]);
  database.run(
    `INSERT INTO cg_revision_evidence
       (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
     VALUES (?, ?, ?, 'COMMENT', 1)`,
    'revision-comment-only',
    imported.evidenceSpanId,
    imported.sourceRevisionId,
  );
  const emptyBytes = Buffer.from('no cognition evidence');
  const emptySource = await commitFileFixture(sourceEvidence, {
    importRequestId: 'import-empty',
    fileOriginId: 'origin-empty',
    userId: 'user-1',
    mode: 'IMPORT_ONLY',
    displayName: 'empty.txt',
    permissionGeneration: 1,
    originalBytes: emptyBytes,
    target: null,
    receivedAtMs: 5,
  });
  const driftingPreview = coordinator.previewCascade({
    requestId: 'preview-drifting',
    userId: 'user-1',
    sourceId: emptySource.sourceId,
    expectedSourceGeneration: 1,
  });
  insertCognition('during-preview', [sharedSource]);
  await expect(driftingPreview).rejects.toThrow(SourceDeletionPreviewInvalid);
  expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM dl_source_deletion_previews WHERE request_id = 'preview-drifting'`)?.count).toBe(0);
  const emptyPreview = await coordinator.previewCascade({
    requestId: 'preview-empty',
    userId: 'user-1',
    sourceId: emptySource.sourceId,
    expectedSourceGeneration: 1,
  });
  expect(emptyPreview.candidateCount).toBe(0);
  await expect(
    coordinator.previewCascade({
      requestId: 'preview-empty',
      userId: 'user-1',
      sourceId: emptySource.sourceId,
      expectedSourceGeneration: 1,
    }),
  ).resolves.toEqual(emptyPreview);
  await expect(
    coordinator.previewCascade({
      requestId: 'preview-empty',
      userId: 'user-1',
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    }),
  ).rejects.toMatchObject({ reason: 'REQUEST_CONFLICT' });
  expect(
    coordinator.cascadePreviewItems({
      previewId: emptyPreview.previewId,
      userId: 'user-1',
      afterOrdinal: -1,
      limit: 100,
    }),
  ).toEqual([]);

  const expiredPreview = await coordinator.previewCascade({
    requestId: 'preview-expired',
    userId: 'user-1',
    sourceId: emptySource.sourceId,
    expectedSourceGeneration: 1,
  });
  database.run(
    `UPDATE dl_source_deletion_previews
     SET status = 'EXPIRED', created_at_ms = 0, expires_at_ms = 1
     WHERE preview_id = ?`,
    expiredPreview.previewId,
  );
  let expiredError: unknown;
  try {
    coordinator.cascadePreviewItems({
      previewId: expiredPreview.previewId,
      userId: 'user-1',
      afterOrdinal: -1,
      limit: 100,
    });
  } catch (error) {
    expiredError = error;
  }
  expect(expiredError).toMatchObject({
    reason: 'EXPIRED',
    code: 'SOURCE_DELETION_PREVIEW_EXPIRED',
  });

  const driftedPreview = await coordinator.previewCascade({
    requestId: 'preview-items-drifted',
    userId: 'user-1',
    sourceId: emptySource.sourceId,
    expectedSourceGeneration: 1,
  });
  insertCognition('after-items-preview', [sharedSource]);
  let driftedError: unknown;
  try {
    coordinator.cascadePreviewItems({
      previewId: driftedPreview.previewId,
      userId: 'user-1',
      afterOrdinal: -1,
      limit: 100,
    });
  } catch (error) {
    driftedError = error;
  }
  expect(driftedError).toMatchObject({
    reason: 'DRIFTED',
    code: 'SOURCE_DELETION_PREVIEW_DRIFTED',
  });

  const stalePreview = await coordinator.previewCascade({
    requestId: 'preview-stale',
    userId: 'user-1',
    sourceId: imported.sourceId,
    expectedSourceGeneration: 1,
  });
  insertCognition('two');
  await expect(
    coordinator.confirmCascade({
      previewId: stalePreview.previewId,
      userId: 'user-1',
      sourceId: imported.sourceId,
    }),
  ).rejects.toThrow(SourceDeletionPreviewInvalid);
  expect(sourceEvidence.findSourceDeletionTarget(imported.sourceId)?.sourceGeneration).toBe(1);
  expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_revisions WHERE lifecycle_state = 'RETRACTED'`)?.count).toBe(0);

  const preview = await coordinator.previewCascade({
    requestId: 'preview-current',
    userId: 'user-1',
    sourceId: imported.sourceId,
    expectedSourceGeneration: 1,
  });
  expect(preview).toMatchObject({
    sourceDisplayName: 'cascade.txt',
    candidateCount: 2,
    deleteCount: 2,
    degradeCount: 1,
    keepCount: 4,
  });
  expect(preview.currentHeadDigest).toBe(
    headSetDigest([
      ['cognition-one', 'revision-one'],
      ['cognition-kept', 'revision-kept'],
      ['cognition-mixed', 'revision-mixed'],
      ['cognition-comment-only', 'revision-comment-only'],
      ['cognition-during-preview', 'revision-during-preview'],
      ['cognition-after-items-preview', 'revision-after-items-preview'],
      ['cognition-two', 'revision-two'],
    ]),
  );
  expect(
    (
      await coordinator.previewCascade({
        requestId: 'preview-current',
        userId: 'user-1',
        sourceId: imported.sourceId,
        expectedSourceGeneration: 1,
      })
    ).previewId,
  ).toBe(preview.previewId);
  await expect(
    coordinator.previewCascade({
      requestId: 'preview-current',
      userId: 'user-1',
      sourceId: emptySource.sourceId,
      expectedSourceGeneration: 1,
    }),
  ).rejects.toThrow(SourceDeletionPreviewInvalid);
  const previewItems = coordinator.cascadePreviewItems({
    previewId: preview.previewId,
    userId: 'user-1',
    afterOrdinal: -1,
    limit: 100,
  });
  expect(preview.candidateBytes).toBe(Buffer.byteLength(JSON.stringify(previewItems), 'utf8'));
  database.exec(`
    CREATE TRIGGER reject_cascade_tombstone BEFORE INSERT ON dl_deletion_tombstones
    BEGIN SELECT RAISE(ABORT, 'synthetic cascade tombstone failure'); END;
  `);
  await expect(
    coordinator.confirmCascade({
      previewId: preview.previewId,
      userId: 'user-1',
      sourceId: imported.sourceId,
    }),
  ).rejects.toThrow('synthetic cascade tombstone failure');
  expect(database.get(`SELECT status, lifecycle_operation_id FROM dl_source_deletion_previews WHERE preview_id = ?`, preview.previewId)).toEqual({
    status: 'ACTIVE',
    lifecycle_operation_id: null,
  });
  expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_revisions WHERE lifecycle_state = 'RETRACTED'`)?.count).toBe(0);
  expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM app_cognition_fts_work_receipts')?.count).toBe(0);
  expect(sourceEvidence.findSourceDeletionTarget(imported.sourceId)?.sourceGeneration).toBe(1);
  database.exec('DROP TRIGGER reject_cascade_tombstone');
  const gardenReceiptsBefore = database.get<{ count: number }>(
    `SELECT count(*) AS count FROM app_projection_work_receipts
     WHERE projection_kind = 'GARDEN' AND owner_kind = 'COGNITION_OPERATION'`,
  )!.count;
  const ownerWatermarkBefore = repository.cognitionHeadIdentity().watermark;
  const result = await coordinator.confirmCascade({
    previewId: preview.previewId,
    userId: 'user-1',
    sourceId: imported.sourceId,
  });
  expect(result.completed).toBe(true);
  expect(database.get(`SELECT operation_kind, status FROM dl_lifecycle_operations WHERE operation_id = ?`, result.operationId)).toEqual({
    operation_kind: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
    status: 'COMPLETED',
  });
  expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_cognitions WHERE lifecycle_state = 'WITHDRAWN'`)?.count).toBe(2);
  expect(repository.cognitionHeadIdentity().watermark).toBe(ownerWatermarkBefore + 1);
  expect(database.all('SELECT owner_kind, owner_object_id, supersedes_revision_id FROM app_cognition_fts_work_receipts')).toEqual([
    { owner_kind: 'COGNITION_OPERATION', owner_object_id: result.operationId, supersedes_revision_id: null },
  ]);
  expect(
    database.get<{ count: number }>(
      `SELECT count(*) AS count FROM app_projection_work_receipts
     WHERE projection_kind = 'GARDEN' AND owner_kind = 'COGNITION_OPERATION'`,
    )?.count,
  ).toBe(gardenReceiptsBefore + 1);
  expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_revision_parents WHERE relation = 'RETRACTS'`)?.count).toBe(2);
  await expect(
    coordinator.confirmCascade({
      previewId: preview.previewId,
      userId: 'user-1',
      sourceId: imported.sourceId,
    }),
  ).rejects.toThrow(SourceDeletionPreviewInvalid);
  expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_revision_parents WHERE relation = 'RETRACTS'`)?.count).toBe(2);
  expect(database.get(`SELECT status, lifecycle_operation_id FROM dl_source_deletion_previews WHERE preview_id = ?`, preview.previewId)).toEqual({
    status: 'CONFIRMED',
    lifecycle_operation_id: result.operationId,
  });
  expect(sourceEvidence.inspectSource(imported.sourceId)).toMatchObject({
    source: { lifecycleState: 'CONTENT_REMOVED' },
    spans: [{ quote: '', eligibleForCognition: false, eligibleForContext: false }],
  });
  expect(dataLifecycle.purgeCompletedLifecycleOperations()).toBe(2);
  expect(database.get(`SELECT preview_id FROM dl_source_deletion_previews WHERE preview_id = ?`, preview.previewId)).toBeUndefined();
});
