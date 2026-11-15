import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { scheduler } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceEvidenceEventConflict, SourceFileImportDeleted, unicodeScalarLength } from '../../modules/source-evidence/source-evidence-values.js';
import { BASELINE_EXACT_QUOTE_SMALL_BATCH_RECEIPTS, SourceExactQuoteIndexWork } from '../../modules/source-evidence/source-exact-quote-index-work.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { BASELINE_EVIDENCE_SPAN_INSERT_BATCH_SIZE } from './source-evidence-span-writer.js';
import { WINDOWS_EVIDENCE_SPAN_INSERT_BATCH_SIZE } from './windows-source-evidence-span-writer.js';
import { WINDOWS_EXACT_QUOTE_SMALL_BATCH_RECEIPTS } from './windows-source-exact-quote-index-execution.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function fileCommand(text: string, overrides: Record<string, unknown> = {}) {
  return {
    importRequestId: 'import-1',
    fileOriginId: 'file-origin-1',
    userId: 'user-1',
    mode: 'IMPORT_ONLY' as const,
    displayName: 'notes.md',
    permissionGeneration: 1,
    originalBytes: Buffer.from(text),
    target: null,
    receivedAtMs: 1,
    ...overrides,
  };
}

function harness(platform: NodeJS.Platform = 'darwin') {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-source-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES (?, 'en', 'done', 1, 1)`, 'user-1');
  database.run(`INSERT INTO uc_agent_registrations VALUES (?, 'codex', 'primary', 1, 1)`, 'agent-1');
  const sourcePersistence = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database), platform);
  const repository = sourcePersistence.repository;
  const exactQuoteIndex = new SourceExactQuoteIndexWork({
    repository: repository.exactQuoteIndex,
    execution: sourcePersistence.exactQuoteIndex.execution,
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  return {
    databasePath: join(directory, 'sapilume.db'),
    database,
    repository,
    sourceEvidence: new SourceEvidence(repository, { deletionBarrierFor: () => null }),
    exactQuoteIndex,
  };
}

async function folderMutationChild(
  databasePath: string,
  action: 'update' | 'delete' | 'descendants' | 'http-delete',
  folderId: string,
  parentFolderId: string | null,
): Promise<unknown> {
  const resources = new TestProcessResourceOwner();
  const child = resources.trackChild(
    spawn(
      process.execPath,
      [fileURLToPath(new URL('../../test-support/source-folder-corruption-child.mjs', import.meta.url)), databasePath, action, folderId, parentFolderId ?? ''],
      {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      },
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`folder child did not start: ${stderr}`)), 10_000);
      child.on('error', reject);
      child.on('close', (code) => reject(new Error(`folder child exited ${code}: ${stderr}`)));
      child.on('message', (message) => {
        const received = message as { type?: string };
        if (received.type === 'ready') {
          clearTimeout(timer);
          timer = setTimeout(() => reject(new Error('SOURCE_FOLDER_OWNER_WATCHDOG: owner did not settle within 1500ms')), 1_500);
        } else if (received.type === 'result') resolve(message);
      });
    });
    expect(await resources.waitForChildClose(child, 2_000)).toBe(true);
    expect(child.exitCode).toBe(0);
    return result;
  } finally {
    clearTimeout(timer);
    await resources.close();
  }
}

async function convergeExactQuoteIndex(work: SourceExactQuoteIndexWork): Promise<void> {
  const maximumClaims = 10_000;
  let claimCount = 0;
  while (claimCount < maximumClaims) {
    const claims = work.claimDue(Date.now(), 100);
    if (claims.length === 0) return;
    for (const claim of claims) await work.executeClaim(claim, new AbortController().signal);
    claimCount += claims.length;
  }
  throw new Error('SOURCE_EXACT_QUOTE_INDEX_DID_NOT_CONVERGE');
}

afterEach(() => {
  productionResourceCleanupPolicy.run('SQLite fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()!.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

describe('global SourceEvidence owner', () => {
  it.each(
    (['self', 'pair', 'long', 'dangling'] as const).flatMap((corruption) =>
      (['move-into', 'move-out', 'delete'] as const).flatMap((action) => [false, true].map((organized) => ({ corruption, action, organized }))),
    ),
  )(
    'rejects damaged folder ancestry without writes under a child watchdog ($corruption, $action, source $organized)',
    async ({ corruption, action, organized }) => {
      const { database, databasePath, sourceEvidence } = harness(process.platform);
      const root = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'A' });
      const child = sourceEvidence.createSourceFolder({ parentFolderId: root.folderId, displayName: 'B' });
      const moving = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'C' });
      let tail = child;
      if (corruption === 'long') {
        for (let index = 0; index < 100; index++) tail = sourceEvidence.createSourceFolder({ parentFolderId: tail.folderId, displayName: `L${index}` });
      }
      if (organized) {
        const imported = await commitFileFixture(sourceEvidence, fileCommand('unchanged folder content'));
        sourceEvidence.organizeSource({ sourceId: imported.sourceId, displayName: null, folderId: root.folderId, expectedOrganizationRevision: 1 });
      }
      database.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
      database.run(
        'UPDATE se_source_folders SET parent_folder_id = ? WHERE folder_id = ?',
        corruption === 'dangling' ? 'missing' : corruption === 'self' ? root.folderId : tail.folderId,
        root.folderId,
      );
      database.exec('PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON;');
      const snapshot = () =>
        database
          .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .map(({ name }) => ({ name, rows: database.all(`SELECT * FROM "${name.replaceAll('"', '""')}"`) }));
      const before = snapshot();
      const result = await folderMutationChild(
        databasePath,
        action === 'delete' ? 'delete' : 'update',
        action === 'move-into' ? moving.folderId : root.folderId,
        action === 'move-into' ? root.folderId : null,
      );
      expect(result).toMatchObject({ errorCode: 'SOURCE_FOLDER_CONFLICT', eventLoopResumed: true });
      if (corruption === 'pair' && action === 'delete' && organized) {
        await expect(folderMutationChild(databasePath, 'descendants', root.folderId, null)).resolves.toMatchObject({
          errorCode: null,
          sourceIds: database.all<{ source_id: string }>('SELECT source_id FROM se_sources ORDER BY source_id').map((row) => row.source_id),
          eventLoopResumed: true,
        });
        await expect(folderMutationChild(databasePath, 'http-delete', root.folderId, null)).resolves.toMatchObject({
          errorCode: 'SOURCE_FOLDER_CONFLICT',
          statusCode: 409,
          subsequentReadStatusCode: 200,
          eventLoopResumed: true,
        });
      }
      expect(snapshot()).toEqual(before);
    },
    20_000,
  );

  it('moves and reparents a 10000-level valid folder tree without a depth cap', async () => {
    const { database, sourceEvidence } = harness(process.platform);
    const root = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Root' });
    const destination = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Destination' });
    database.transaction(() => {
      for (let index = 0; index < 10_000; index++) {
        database.run(
          'INSERT INTO se_source_folders VALUES (?, ?, ?, 1, 1, 1)',
          `deep-${index}`,
          index === 0 ? root.folderId : `deep-${index - 1}`,
          `Level ${index}`,
        );
      }
    });
    const imported = await commitFileFixture(sourceEvidence, fileCommand('deep folder content'));
    sourceEvidence.organizeSource({ sourceId: imported.sourceId, displayName: null, folderId: 'deep-5000', expectedOrganizationRevision: 1 });
    expect(
      sourceEvidence.updateSourceFolder({ folderId: 'deep-9999', parentFolderId: destination.folderId, displayName: 'Moved', expectedFolderRevision: 1 }),
    ).toMatchObject({ parentFolderId: destination.folderId, folderRevision: 2 });
    expect(sourceEvidence.deleteSourceFolder({ folderId: root.folderId, expectedFolderRevision: 1 })).toEqual([
      expect.objectContaining({ folderId: 'deep-0', parentFolderId: null, folderRevision: 2 }),
    ]);
    expect(sourceEvidence.listSourceFolders()).toHaveLength(10_001);
    expect(sourceEvidence.sourceOrganization(imported.sourceId)).toMatchObject({ folderId: 'deep-5000', organizationRevision: 2 });
    expect(sourceEvidence.inspectSource(imported.sourceId)?.latestRevision?.revisionSeq).toBe(1);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  }, 20_000);

  it('reads current Source identity without loading evidence bodies or retaining pre-deletion state', async () => {
    const { repository, sourceEvidence } = harness();
    const committed = await commitFileFixture(sourceEvidence, fileCommand('Private body.'));
    const content = vi.spyOn(repository, 'readContentObject');
    const spans = vi.spyOn(repository, 'findSpanJoinsForSource');
    expect(sourceEvidence.readSourceRecord(committed.sourceId)).toMatchObject({
      sourceId: committed.sourceId,
      userId: 'user-1',
      sourceGeneration: 1,
      lifecycleState: 'ACTIVE',
    });
    sourceEvidence.markSourceDeletePending(committed.sourceId, 1);
    expect(sourceEvidence.readSourceRecord(committed.sourceId)).toMatchObject({ lifecycleState: 'DELETE_PENDING', sourceGeneration: 2 });
    expect(sourceEvidence.readSourceRecord('missing-source')).toBeNull();
    expect(content).not.toHaveBeenCalled();
    expect(spans).not.toHaveBeenCalled();
  });

  it('reads exact-quote index readiness with one SQLite round trip', () => {
    const { database, repository } = harness();
    const get = vi.spyOn(database, 'get');
    expect(repository.exactQuoteIndex.readiness()).toBe('CURRENT');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('hides a still-present exact quote at the deletion barrier and after index work resumes', async () => {
    const { database, repository, exactQuoteIndex } = harness();
    const lifecycle = new SqliteDataLifecycleRepository(database, new ReadModelStore(database));
    const sourceEvidence = new SourceEvidence(repository, {
      deletionBarrierFor: (_target, sourceId) => lifecycle.latestSourceTombstone(sourceId),
    });
    const imported = await commitFileFixture(sourceEvidence, fileCommand('Private quote before deletion.'));
    const spanId = repository.findSpanJoinsByRevisionIds([imported.sourceRevisionId])[0]!.evidenceSpanId;
    const read = () => sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [spanId] }).spans[0]!;
    expect(read()).toMatchObject({ quote: 'Private quote before deletion.', eligibleForCognition: true });

    database.run(
      `INSERT INTO dl_deletion_tombstones (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
       VALUES (?, 'source', ?, 1, 2, ?, ?)`,
      'tombstone-p5-m10',
      imported.sourceId,
      imported.sourceId,
      Date.now(),
    );
    expect(read()).toMatchObject({ quote: '', eligibleForCognition: false, eligibleForContext: false });
    await convergeExactQuoteIndex(exactQuoteIndex);
    expect(read()).toMatchObject({ quote: '', eligibleForCognition: false, eligibleForContext: false });
  });

  it('reads 101 exact spans in one frozen transaction using fixed bounded batches and stable request order', async () => {
    const { database, repository, sourceEvidence } = harness();
    const paragraphs = Array.from({ length: 101 }, (_, index) => `paragraph ${index}`);
    const committed = await commitFileFixture(sourceEvidence, fileCommand(paragraphs.join('\n\n')));
    const evidenceSpanIds = repository
      .findSpanJoinsByRevisionIds([committed.sourceRevisionId])
      .map(({ evidenceSpanId }) => evidenceSpanId)
      .reverse();
    const originalFind = repository.findSpanJoinsByIds.bind(repository);
    const transactionStates: boolean[] = [];
    const find = vi.spyOn(repository, 'findSpanJoinsByIds').mockImplementation((requestedIds) => {
      transactionStates.push(database.inTransaction);
      return originalFind(requestedIds);
    });

    const bundle = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'CONTEXT_PACKAGING',
      evidenceSpanIds,
    });

    expect(bundle.spans.map(({ evidenceSpanId }) => evidenceSpanId)).toEqual(evidenceSpanIds);
    expect(find.mock.calls.map(([requestedIds]) => requestedIds.length)).toEqual([100, 1]);
    expect(transactionStates).toEqual([true, true]);
  });

  it.each(['darwin', 'win32'] as const)('prepares cheap file spans without fixed-count timer waits on %s', async (platform) => {
    const { sourceEvidence } = harness(platform);
    const text = Array.from({ length: 512 }, (_, index) => `paragraph ${index}`).join('\n\n');
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    // Assert the scheduling decision even when a regression waits on every span.
    const wait = vi.spyOn(scheduler, 'wait').mockResolvedValue(undefined);
    try {
      const prepared = await sourceEvidence.prepareFileIngestion({ ...fileCommand(text), fileName: 'notes.md', declaredMimeType: 'text/markdown' });
      expect(wait).not.toHaveBeenCalled();
      expect(prepared.spans).toHaveLength(512);
      for (const span of prepared.spans) {
        expect(span.quoteSha256).toBe(
          createHash('sha256').update(prepared.command.canonicalBytes.subarray(span.startUtf8Byte, span.endUtf8Byte)).digest('hex'),
        );
      }
    } finally {
      wait.mockRestore();
      clock.mockRestore();
    }
  });

  it.each(['darwin', 'win32'] as const)('yields during expensive file preparation before reaching a span-count batch on %s', async (platform) => {
    const { sourceEvidence } = harness(platform);
    const text = Array.from({ length: 8 }, (_, index) => `paragraph ${index}`).join('\n\n');
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (elapsed += 5));
    const wait = vi.spyOn(scheduler, 'wait');
    try {
      const prepared = await sourceEvidence.prepareFileIngestion({ ...fileCommand(text), fileName: 'notes.md', declaredMimeType: 'text/markdown' });
      expect(wait.mock.calls.length).toBeGreaterThan(0);
      expect(prepared.spans).toHaveLength(8);
      expect(prepared.command.canonicalBytes.toString('utf8')).toBe(text);
    } finally {
      wait.mockRestore();
      clock.mockRestore();
    }
  });

  it('measures export eligibility without BLOB reads and loads each selected content once', async () => {
    const { database, repository, sourceEvidence } = harness();
    const committed = await commitFileFixture(sourceEvidence, fileCommand('a'.repeat(200)));
    const revision = repository.findRevisionById(committed.sourceRevisionId)!;
    const evidence = repository.findEvidenceByRevision(committed.sourceRevisionId)!;
    const contentId = revision.contentId!;
    // Spies retain returned payloads even when a regression reads once per span.
    // Keep that failure path bounded; call counts assert the batching contract.
    const payload = Buffer.alloc(1024 * 1024, 0x61);
    database.run(
      `UPDATE se_content_objects SET sha256=?, byte_length=?, payload=? WHERE content_id=?`,
      createHash('sha256').update(payload).digest('hex'),
      payload.byteLength,
      payload,
      contentId,
    );
    const spans = repository.insertEvidenceSpans(
      Array.from({ length: 200 }, (_, index) => ({
        evidenceId: evidence.evidenceId,
        startUtf8Byte: index,
        endUtf8Byte: index + 1,
        quoteSha256: sha256('a'),
        lineStart: 1,
        lineEnd: 1,
        createdAtMs: 2,
      })),
    );
    const refs = spans.map((span) => ({ evidenceSpanId: span.evidenceSpanId, sourceRevisionId: committed.sourceRevisionId }));
    const metadataReads = vi.spyOn(repository, 'readContentObjectMetadata');
    const payloadReads = vi.spyOn(repository, 'readContentObject');

    expect(sourceEvidence.measureExportEvidenceSpans({ refs })).toEqual({ spanCount: 200, quoteBytes: 200, omittedCount: 0 });
    expect(metadataReads).toHaveBeenCalledTimes(1);
    expect(metadataReads).toHaveBeenCalledWith([contentId]);
    expect(payloadReads).not.toHaveBeenCalled();

    metadataReads.mockClear();
    payloadReads.mockClear();
    const exported = sourceEvidence.exportEvidenceSpans({ refs });
    expect(exported.spans).toHaveLength(200);
    expect(exported.spans.map((span) => span.quote)).toEqual(Array.from({ length: 200 }, () => 'a'));
    expect(exported.omittedCount).toBe(0);
    expect(metadataReads).toHaveBeenCalledTimes(1);
    expect(metadataReads).toHaveBeenCalledWith([contentId]);
    expect(payloadReads).toHaveBeenCalledTimes(1);
    expect(payloadReads).toHaveBeenCalledWith(contentId);
    metadataReads.mockRestore();
    payloadReads.mockRestore();
  }, 20_000);

  it.each([
    { platform: 'darwin' as const, batchSize: BASELINE_EVIDENCE_SPAN_INSERT_BATCH_SIZE },
    { platform: 'win32' as const, batchSize: WINDOWS_EVIDENCE_SPAN_INSERT_BATCH_SIZE },
  ])('binds evidence spans in bounded $platform batches with equivalent records', async (strategy) => {
    const { database, sourceEvidence } = harness(strategy.platform);
    const run = vi.spyOn(database, 'run');
    const paragraphs = Array.from({ length: 4_001 }, (_, index) => `paragraph ${index}`);
    const committed = await commitFileFixture(sourceEvidence, fileCommand(paragraphs.join('\n\n')));

    expect(committed.outcome).toBe('COMMITTED');
    expect(sourceEvidence.inspectSource(committed.sourceId)?.evidenceSpanCount).toBe(paragraphs.length);
    expect(run.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO se_evidence_spans')).length).toBe(
      Math.ceil(paragraphs.length / strategy.batchSize),
    );
    run.mockRestore();
  });

  it.each([{ platform: 'darwin' as const }, { platform: 'win32' as const }])(
    'rolls back a failing $platform evidence-span batch atomically',
    async ({ platform }) => {
      const { database, repository, sourceEvidence } = harness(platform);
      const committed = await commitFileFixture(sourceEvidence, fileCommand('atomic span seed'));
      const evidence = repository.findEvidenceByRevision(committed.sourceRevisionId);
      if (evidence === null) throw new Error('span atomicity fixture has no evidence');
      const count = () => database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_evidence_spans')!.count;
      const before = count();

      expect(() =>
        repository.insertEvidenceSpans([
          {
            evidenceId: evidence.evidenceId,
            startUtf8Byte: 0,
            endUtf8Byte: 1,
            quoteSha256: `sha256:${'a'.repeat(64)}`,
            lineStart: null,
            lineEnd: null,
            createdAtMs: 2,
          },
          {
            evidenceId: 'missing-evidence',
            startUtf8Byte: 0,
            endUtf8Byte: 1,
            quoteSha256: `sha256:${'b'.repeat(64)}`,
            lineStart: null,
            lineEnd: null,
            createdAtMs: 2,
          },
        ]),
      ).toThrow();
      expect(count()).toBe(before);
    },
  );

  it('commits and replays a Project-free connector turn through one Source lineage', () => {
    const { database, sourceEvidence } = harness();
    const payload = 'hello global cognition';
    const payloadHash = sha256(payload);
    const accepted = sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        origin: 'LIVE',
        bridgeRequestId: 'request-1',
        agentSessionGeneration: 1,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        stopCycle: null,
        stopHookActive: null,
        payloadSha256: payloadHash,
        payload,
        cwdHint: '/synthetic/hint',
        occurredAtMs: 1,
        capturedAtMs: 2,
      },
      { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
    );
    const replayAcceptance = sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        origin: 'LIVE',
        bridgeRequestId: 'request-2',
        agentSessionGeneration: 2,
        permissionGeneration: 2,
        deletionGenerationObserved: 0,
        stopCycle: null,
        stopHookActive: null,
        payloadSha256: payloadHash,
        payload,
        cwdHint: '/changed/relevance/hint',
        occurredAtMs: 1,
        capturedAtMs: 3,
      },
      { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
    );
    expect(replayAcceptance).toEqual({ ...accepted, outcome: 'NO_CHANGE_IDEMPOTENT' });

    const command = {
      connectorTurnId: accepted.connectorTurnId,
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
      payload,
      payloadSha256: payloadHash,
      cwdHint: '/synthetic/hint',
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: 1,
      capturedAtMs: 2,
      receivedAtMs: 3,
    };
    const committed = sourceEvidence.connectorCapture.capture(command);
    const replayed = sourceEvidence.connectorCapture.capture(command);

    const claim = sourceEvidence.connectorCapture.claim(accepted.inboxId!, 30_000)!;
    sourceEvidence.connectorCapture.complete(accepted.inboxId!, claim.claimToken, committed.sourceRevisionId);
    expect(sourceEvidence.connectorCapture.inbox(accepted.inboxId!)).toMatchObject({
      status: 'committed',
      payload: null,
    });
    expect(sourceEvidence.connectorCapture.purgeTerminal(Date.now() + 1, 10)).toBe(1);
    const replayAfterReceiptPurge = sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        origin: 'LIVE',
        bridgeRequestId: 'request-after-purge',
        agentSessionGeneration: 3,
        permissionGeneration: 3,
        deletionGenerationObserved: 0,
        stopCycle: null,
        stopHookActive: null,
        payloadSha256: payloadHash,
        payload,
        cwdHint: null,
        occurredAtMs: 1,
        capturedAtMs: 4,
      },
      { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
    );

    expect(committed.outcome).toBe('COMMITTED');
    expect(replayed).toEqual({ ...committed, outcome: 'REPLAYED' });
    expect(replayAfterReceiptPurge).toEqual({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: null,
      connectorTurnId: accepted.connectorTurnId,
      stopCycle: null,
    });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_turns')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_inbox')?.count).toBe(0);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_sources')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_source_revisions')?.count).toBe(1);
    expect(
      sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'USER_INSPECTION',
        evidenceSpanIds: [committed.evidenceSpanId],
      }).spans[0],
    ).toMatchObject({ quote: payload, eligibleForCognition: true });
  });

  it('persists an adapter continuity cursor or typed gap with the canonical connector turn', () => {
    const { sourceEvidence } = harness();
    const common = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
      origin: 'LIVE' as const,
      bridgeRequestId: 'request-continuity',
      agentSessionGeneration: 1,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256: sha256('prompt'),
      payload: 'prompt',
      cwdHint: null,
      occurredAtMs: null,
      capturedAtMs: 1,
    };

    const accepted = sourceEvidence.connectorCapture.accept(
      { userId: 'user-1', ...common, nativeCursor: 'cursor-9' },
      {
        maxPendingEvents: 10,
        maxPendingPayloadBytes: 10_000,
      },
    );
    expect(sourceEvidence.connectorCapture.findEvent(common)).toMatchObject({
      connectorTurnId: accepted.connectorTurnId,
      nativeCursor: 'cursor-9',
      continuityGap: null,
    });
    sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        ...common,
        nativeTurnId: 'native-turn-gap',
        bridgeRequestId: 'request-gap',
        nativeCursor: null,
        continuityGap: { code: 'CORE_UNREACHABLE', afterCursor: 'cursor-9' },
      },
      { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
    );
    expect(sourceEvidence.connectorCapture.findEvent({ ...common, nativeTurnId: 'native-turn-gap' })).toMatchObject({
      nativeCursor: null,
      continuityGap: { code: 'CORE_UNREACHABLE', afterCursor: 'cursor-9' },
    });
    expect(() =>
      sourceEvidence.connectorCapture.accept(
        { userId: 'user-1', ...common, continuityGap: { code: 'CORE_UNREACHABLE', afterCursor: 'cursor-8' } },
        { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
      ),
    ).toThrow(SourceEvidenceEventConflict);
  });

  it('orders one native turn before its Stop and recovers an expired owner claim', () => {
    const { sourceEvidence } = harness();
    const common = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      agentSessionGeneration: 1,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      cwdHint: null,
      occurredAtMs: null,
      capturedAtMs: 1,
      origin: 'LIVE',
    } as const;
    const prompt = sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        ...common,
        eventKind: 'USER_PROMPT_SUBMITTED',
        bridgeRequestId: 'request-user',
        stopCycle: null,
        stopHookActive: null,
        payloadSha256: sha256('prompt'),
        payload: 'prompt',
      },
      { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
    );
    const stop = sourceEvidence.connectorCapture.accept(
      {
        userId: 'user-1',
        ...common,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'request-stop',
        stopCycle: 1,
        stopHookActive: true,
        payloadSha256: sha256('answer'),
        payload: 'answer',
      },
      { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 },
    );

    expect(sourceEvidence.connectorCapture.hasEarlierEvent(stop.inboxId!)).toBe(true);
    expect(sourceEvidence.connectorCapture.claim(stop.inboxId!, 30_000)).toBeNull();
    const promptClaim = sourceEvidence.connectorCapture.claim(prompt.inboxId!, 1)!;
    expect(promptClaim.record.status).toBe('running');
    expect(sourceEvidence.connectorCapture.recoverExpired(promptClaim.leaseUntilMs + 1)).toBe(1);
    expect(sourceEvidence.connectorCapture.inbox(prompt.inboxId!)).toMatchObject({
      status: 'retry_wait',
      lastErrorCode: 'CLAIM_EXPIRED',
    });
  });

  it('permanently binds file replay and removes content without erasing identity', async () => {
    const { database, sourceEvidence, exactQuoteIndex } = harness();
    const canonicalText = 'alpha\n\nbeta';
    const command = {
      importRequestId: 'import-1',
      fileOriginId: 'file-origin-1',
      userId: 'user-1',
      mode: 'IMPORT_AND_DISTILL' as const,
      displayName: 'notes.md',
      permissionGeneration: 1,
      originalBytes: Buffer.from(canonicalText),
      target: null,
      receivedAtMs: 1,
    };
    const committed = await commitFileFixture(sourceEvidence, command);
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, source_id, source_revision_id,
         target_span_refs_json, context_span_refs_json, observed_deletion_generation,
         processor_version, priority, subject_key, created_at_ms
       ) VALUES ('trigger-1', 'AUTOMATIC_WINDOW', ?, ?, '[]', '[]', 0, 'test', 1, 'subject-1', 1)`,
      committed.sourceId,
      committed.sourceRevisionId,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest,
         permission_snapshot_json, due_at_ms, created_at_ms, updated_at_ms
       ) VALUES ('operation-1', 'trigger-1', 'received', 'digest', '{}', 1, 1, 1)`,
    );
    sourceEvidence.bindImportDistillationOperation('import-1', 'operation-1');
    const replayed = await commitFileFixture(sourceEvidence, command);
    expect(replayed).toMatchObject({
      outcome: 'REPLAYED',
      sourceId: committed.sourceId,
      distillationOperationId: 'operation-1',
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claim = exactQuoteIndex.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
      exactQuoteIndex.failClaim(claim, { errorCode: 'SYNTHETIC_INDEX_FAILURE' });
    }
    expect(sourceEvidence.exactQuoteIndexReadiness()).toBe('FAILED');

    const target = sourceEvidence.findSourceDeletionTarget(committed.sourceId)!;
    const pending = sourceEvidence.markSourceDeletePending(target.sourceId, target.sourceGeneration);
    sourceEvidence.removeSourceContent(target.sourceId, pending.sourceGeneration);
    expect(sourceEvidence.exactQuoteIndexReadiness()).toBe('CURRENT');
    expect(sourceEvidence.isSourceRevisionAvailable(committed.sourceId, committed.sourceRevisionId)).toBe(false);

    const detail = sourceEvidence.inspectSource(committed.sourceId)!;
    expect(detail.source.lifecycleState).toBe('CONTENT_REMOVED');
    expect(detail.latestRevision?.sourceRevisionId).toBe(committed.sourceRevisionId);
    expect(detail.spans).toHaveLength(2);
    expect(detail.spans.every((span) => span.quote === '' && !span.eligibleForCognition)).toBe(true);
    const firstPage = sourceEvidence.inspectSource(committed.sourceId, { limit: 1 })!;
    expect(firstPage).toMatchObject({ evidenceSpanCount: 2 });
    expect(firstPage.spans).toHaveLength(1);
    expect(firstPage.nextSpanCursor).not.toBeNull();
    const secondPage = sourceEvidence.inspectSource(committed.sourceId, {
      after: firstPage.nextSpanCursor!,
      limit: 1,
    })!;
    expect(secondPage.spans).toHaveLength(1);
    expect(secondPage.spans[0]?.evidenceSpanId).not.toBe(firstPage.spans[0]?.evidenceSpanId);
    expect(secondPage.nextSpanCursor).toBeNull();
    const focusedPage = sourceEvidence.inspectSource(committed.sourceId, {
      focusEvidenceSpanId: secondPage.spans[0]!.evidenceSpanId,
      limit: 1,
    })!;
    expect(focusedPage.focusEvidenceSpanId).toBe(secondPage.spans[0]!.evidenceSpanId);
    expect(focusedPage.spans.map((span) => span.evidenceSpanId)).toEqual([secondPage.spans[0]!.evidenceSpanId, firstPage.spans[0]!.evidenceSpanId]);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM se_exact_quote_documents AS document
       JOIN se_source_revisions AS revision
         ON revision.source_revision_id = document.source_revision_id
       WHERE revision.source_id = ?`,
        committed.sourceId,
      )?.count,
    ).toBe(0);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM se_exact_quote_index
       WHERE se_exact_quote_index MATCH '"alpha"'`,
      )?.count,
    ).toBe(0);
    await expect(commitFileFixture(sourceEvidence, command)).rejects.toThrow(SourceFileImportDeleted);
    const recreated = await commitFileFixture(sourceEvidence, {
      ...command,
      importRequestId: 'import-2',
      fileOriginId: 'file-origin-2',
      receivedAtMs: 2,
    });
    expect(recreated.sourceId).not.toBe(committed.sourceId);
    expect(recreated.sourceRevisionId).not.toBe(committed.sourceRevisionId);
    expect(sourceEvidence.findImportByRequestId('import-1')).toMatchObject({
      originalSha256: null,
      canonicalSha256: null,
      sourceDeletedAtMs: expect.any(Number),
    });
    // The representation survives content removal; only the payload is erased.
    expect(
      database.get(
        `SELECT representation.output_content_object_id AS contentId, content.payload AS payload
       FROM se_source_representations AS representation
       JOIN se_source_revisions AS revision USING (source_revision_id)
       JOIN se_content_objects AS content
         ON content.content_id = representation.output_content_object_id
       WHERE revision.source_id = ?`,
        committed.sourceId,
      ),
    ).toEqual({ contentId: expect.any(String), payload: null });
    expect(database.get('SELECT display_name, observed_path_hint FROM se_source_organizations WHERE source_id = ?', committed.sourceId)).toEqual({
      display_name: 'notes.md',
      observed_path_hint: null,
    });
  });

  it('derives exactly one representation per FILE revision through the parser registry', async () => {
    const { database, sourceEvidence } = harness();
    const canonical = Buffer.from('# Title\n\nbody', 'utf8');
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]);
    const command = {
      importRequestId: 'import-md',
      fileOriginId: 'origin-md',
      userId: 'user-1',
      mode: 'IMPORT_ONLY' as const,
      displayName: 'doc.md',
      permissionGeneration: 1,
      originalBytes: original,
      target: null,
      receivedAtMs: 7,
    };
    const committed = await commitFileFixture(sourceEvidence, command);
    const revision = database.get<{ content_id: string }>(
      'SELECT content_id FROM se_source_revisions WHERE source_revision_id = ?',
      committed.sourceRevisionId,
    )!;
    expect(
      database.get(
        `SELECT parser_id, parser_version, input_byte_length, input_sha256,
              output_content_object_id, output_sha256, warnings_json, created_at_ms
       FROM se_source_representations WHERE source_revision_id = ?`,
        committed.sourceRevisionId,
      ),
    ).toEqual({
      parser_id: 'markdown',
      parser_version: 1,
      input_byte_length: original.length,
      input_sha256: createHash('sha256').update(original).digest('hex'),
      output_content_object_id: revision.content_id,
      output_sha256: createHash('sha256').update(canonical).digest('hex'),
      warnings_json: '["UTF8_BOM_STRIPPED"]',
      created_at_ms: 7,
    });

    // Replay freezes the same representation; the text parser binds .txt.
    await expect(commitFileFixture(sourceEvidence, command)).resolves.toMatchObject({
      outcome: 'REPLAYED',
      sourceRevisionId: committed.sourceRevisionId,
    });
    const textCommand = fileCommand('plain body', {
      importRequestId: 'import-txt',
      fileOriginId: 'origin-txt',
      displayName: 'plain.txt',
    });
    const textCommitted = await commitFileFixture(sourceEvidence, textCommand);
    expect(
      database.get(
        `SELECT parser_id, warnings_json FROM se_source_representations
       WHERE source_revision_id = ?`,
        textCommitted.sourceRevisionId,
      ),
    ).toEqual({ parser_id: 'text', warnings_json: '[]' });
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_source_representations')?.count).toBe(2);
    // Every span stays byte-exact against the representation output payload.
    const spans = database.all<{
      quote_sha256: string;
      start_utf8_byte: number;
      end_utf8_byte: number;
      payload: Buffer;
    }>(
      `SELECT span.quote_sha256, span.start_utf8_byte, span.end_utf8_byte, content.payload
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence USING (evidence_id)
       JOIN se_source_representations AS representation
         ON representation.source_revision_id = evidence.source_revision_id
       JOIN se_content_objects AS content
         ON content.content_id = representation.output_content_object_id`,
    );
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(createHash('sha256').update(span.payload.subarray(span.start_utf8_byte, span.end_utf8_byte)).digest('hex')).toBe(span.quote_sha256);
    }
  });

  it('rolls back the whole file commit when the representation cannot be written', async () => {
    const { database, sourceEvidence } = harness();
    database.exec(`
      CREATE TRIGGER reject_representation BEFORE INSERT ON se_source_representations
      BEGIN SELECT RAISE(ABORT, 'synthetic representation failure'); END;
    `);

    await expect(commitFileFixture(sourceEvidence, fileCommand('rollback body'))).rejects.toThrow('synthetic representation failure');

    for (const table of [
      'se_sources',
      'se_source_revisions',
      'se_content_objects',
      'se_evidence',
      'se_evidence_spans',
      'se_import_receipts',
      'se_source_representations',
    ] as const) {
      expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)?.count).toBe(0);
    }
  });

  it('updates a FILE only through explicit revision CAS and replays every request to its original commit', async () => {
    const { database, sourceEvidence, exactQuoteIndex } = harness();
    const firstCommand = fileCommand('first');
    const first = await commitFileFixture(sourceEvidence, firstCommand);
    const secondCommand = fileCommand('second', {
      importRequestId: 'import-2',
      fileOriginId: null,
      target: { sourceId: first.sourceId, expectedSourceRevisionId: first.sourceRevisionId },
      receivedAtMs: 2,
    });
    const second = await commitFileFixture(sourceEvidence, secondCommand);

    await convergeExactQuoteIndex(exactQuoteIndex);
    expect(
      database.all(
        `SELECT document.source_revision_id AS revisionId
       FROM se_exact_quote_documents AS document
       ORDER BY document.source_revision_id`,
      ),
    ).toEqual([{ revisionId: second.sourceRevisionId }]);
    await expect(sourceEvidence.resolveExactQuote({ quote: 'first' })).resolves.toEqual({ outcome: 'NOT_FOUND' });
    await expect(sourceEvidence.resolveExactQuote({ quote: 'second' })).resolves.toMatchObject({ outcome: 'UNIQUE' });

    expect(second.sourceId).toBe(first.sourceId);
    expect(second.sourceRevisionId).not.toBe(first.sourceRevisionId);
    expect(sourceEvidence.isSourceRevisionAvailable(first.sourceId, first.sourceRevisionId)).toBe(true);
    expect(sourceEvidence.isSourceRevisionAvailable(first.sourceId, second.sourceRevisionId)).toBe(true);
    expect(sourceEvidence.isSourceRevisionAvailable('different-source', first.sourceRevisionId)).toBe(false);
    expect(
      database.all(
        `SELECT source_revision_id AS id, parent_source_revision_id AS parent, revision_seq AS seq
       FROM se_source_revisions WHERE source_id = ? ORDER BY revision_seq`,
        first.sourceId,
      ),
    ).toEqual([
      { id: first.sourceRevisionId, parent: null, seq: 1 },
      { id: second.sourceRevisionId, parent: first.sourceRevisionId, seq: 2 },
    ]);
    expect(sourceEvidence.inspectSource(first.sourceId)?.latestRevision?.sourceRevisionId).toBe(second.sourceRevisionId);
    await expect(commitFileFixture(sourceEvidence, firstCommand)).resolves.toMatchObject({
      outcome: 'REPLAYED',
      sourceRevisionId: first.sourceRevisionId,
      evidenceId: first.evidenceId,
      evidenceSpanId: first.evidenceSpanId,
    });
    await expect(commitFileFixture(sourceEvidence, secondCommand)).resolves.toMatchObject({
      outcome: 'REPLAYED',
      sourceRevisionId: second.sourceRevisionId,
      evidenceId: second.evidenceId,
      evidenceSpanId: second.evidenceSpanId,
    });
    await expect(
      commitFileFixture(
        sourceEvidence,
        fileCommand('stale', {
          importRequestId: 'import-stale',
          fileOriginId: null,
          target: { sourceId: first.sourceId, expectedSourceRevisionId: first.sourceRevisionId },
        }),
      ),
    ).rejects.toThrowError(expect.objectContaining({ code: 'SOURCE_FILE_REVISION_CONFLICT' }));
  });

  it('rebuilds a failed exact index from its frozen first document identity', async () => {
    const { database, sourceEvidence, exactQuoteIndex } = harness();
    await commitFileFixture(sourceEvidence, fileCommand('rebuild target'));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claim = exactQuoteIndex.claimDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
      exactQuoteIndex.failClaim(claim, { errorCode: 'SYNTHETIC_INDEX_FAILURE' });
    }
    expect(sourceEvidence.exactQuoteIndexReadiness()).toBe('FAILED');
    expect(exactQuoteIndex.rebuildIfFailed(Date.now())).toBe(1);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_exact_quote_documents')).toEqual({
      count: 1,
    });
    await convergeExactQuoteIndex(exactQuoteIndex);
    await expect(sourceEvidence.resolveExactQuote({ quote: 'rebuild' })).resolves.toMatchObject({ outcome: 'UNIQUE' });
  });

  it('uses folder and organization CAS without changing Source or content revision identity', async () => {
    const { sourceEvidence } = harness();
    const imported = await commitFileFixture(sourceEvidence, fileCommand('folder content'));
    const root = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: ' Root ' });
    const child = sourceEvidence.createSourceFolder({ parentFolderId: root.folderId, displayName: 'Child' });
    expect(() =>
      sourceEvidence.updateSourceFolder({
        folderId: root.folderId,
        parentFolderId: child.folderId,
        displayName: root.displayName,
        expectedFolderRevision: root.folderRevision,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_FOLDER_CONFLICT' }));

    const organized = sourceEvidence.organizeSource({
      sourceId: imported.sourceId,
      displayName: 'Renamed.md',
      folderId: root.folderId,
      expectedOrganizationRevision: 1,
    });
    expect(organized).toMatchObject({ organizationRevision: 2, folderId: root.folderId });
    expect(() =>
      sourceEvidence.organizeSource({
        sourceId: imported.sourceId,
        displayName: 'stale.md',
        folderId: null,
        expectedOrganizationRevision: 1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_ORGANIZATION_CONFLICT' }));

    sourceEvidence.deleteSourceFolder({
      folderId: root.folderId,
      expectedFolderRevision: root.folderRevision,
    });
    expect(sourceEvidence.listSourceFolders()).toEqual([expect.objectContaining({ folderId: child.folderId, parentFolderId: null, folderRevision: 2 })]);
    expect(sourceEvidence.sourceOrganization(imported.sourceId)).toMatchObject({
      displayName: 'Renamed.md',
      folderId: null,
      organizationRevision: 3,
    });
    expect(sourceEvidence.inspectSource(imported.sourceId)?.latestRevision?.revisionSeq).toBe(1);
  });

  it('returns each reparented child revision and retains real concurrent folder CAS conflicts', () => {
    const { sourceEvidence } = harness();
    const root = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Root' });
    const child = sourceEvidence.createSourceFolder({ parentFolderId: root.folderId, displayName: 'Child' });
    const destination = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Destination' });

    const reparented = sourceEvidence.deleteSourceFolder({
      folderId: root.folderId,
      expectedFolderRevision: root.folderRevision,
    });
    expect(reparented).toEqual([{ ...child, parentFolderId: null, folderRevision: 2, updatedAtMs: expect.any(Number) }]);
    const renamed = sourceEvidence.updateSourceFolder({
      folderId: child.folderId,
      parentFolderId: null,
      displayName: 'Renamed',
      expectedFolderRevision: reparented[0]!.folderRevision,
    });
    const moved = sourceEvidence.updateSourceFolder({
      folderId: child.folderId,
      parentFolderId: destination.folderId,
      displayName: renamed.displayName,
      expectedFolderRevision: renamed.folderRevision,
    });
    expect(
      sourceEvidence.deleteSourceFolder({
        folderId: child.folderId,
        expectedFolderRevision: moved.folderRevision,
      }),
    ).toEqual([]);

    const concurrentRoot = sourceEvidence.createSourceFolder({ parentFolderId: null, displayName: 'Concurrent root' });
    const concurrentChild = sourceEvidence.createSourceFolder({ parentFolderId: concurrentRoot.folderId, displayName: 'Concurrent child' });
    const [childAfterDelete] = sourceEvidence.deleteSourceFolder({
      folderId: concurrentRoot.folderId,
      expectedFolderRevision: concurrentRoot.folderRevision,
    });
    sourceEvidence.updateSourceFolder({
      folderId: concurrentChild.folderId,
      parentFolderId: null,
      displayName: 'External rename',
      expectedFolderRevision: childAfterDelete!.folderRevision,
    });
    expect(() =>
      sourceEvidence.updateSourceFolder({
        folderId: concurrentChild.folderId,
        parentFolderId: null,
        displayName: 'Stale UI rename',
        expectedFolderRevision: childAfterDelete!.folderRevision,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_FOLDER_CONFLICT' }));
  });

  it('bounds an uninterrupted quote burst but reuses a timer turn already completed between requests', async () => {
    const { sourceEvidence, exactQuoteIndex } = harness();
    await commitFileFixture(sourceEvidence, fileCommand('prefix target suffix'));
    await convergeExactQuoteIndex(exactQuoteIndex);
    let now = 0;
    const pendingTurns: Array<() => void> = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(scheduler, 'wait').mockImplementation(() => new Promise<void>((resolve) => pendingTurns.push(resolve)));
    try {
      await expect(sourceEvidence.resolveExactQuote({ quote: 'target' })).resolves.toMatchObject({ outcome: 'UNIQUE' });
      now = 9;
      let completed = false;
      const second = sourceEvidence.resolveExactQuote({ quote: 'target' }).then((result) => {
        completed = true;
        return result;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(completed).toBe(false);
      pendingTurns.shift()!();
      await expect(second).resolves.toMatchObject({ outcome: 'UNIQUE' });
      pendingTurns.shift()!();
      await Promise.resolve();
      now = 100;
      await expect(sourceEvidence.resolveExactQuote({ quote: 'target' })).resolves.toMatchObject({ outcome: 'UNIQUE' });
      expect(pendingTurns).toHaveLength(1);
    } finally {
      for (const resolve of pendingTurns) resolve();
      vi.restoreAllMocks();
    }
  });

  it('resolves exact quote by bounded byte occurrence and rejects undersized targets', async () => {
    const { sourceEvidence, exactQuoteIndex, repository } = harness();
    await commitFileFixture(sourceEvidence, fileCommand('prefix target suffix'));
    await commitFileFixture(
      sourceEvidence,
      fileCommand('emoji 🙂🙃🙂 boundary', {
        importRequestId: 'import-emoji',
        fileOriginId: 'file-origin-emoji',
      }),
    );
    await expect(sourceEvidence.resolveExactQuote({ quote: 'ab' })).rejects.toMatchObject({
      code: 'EXACT_QUOTE_TOO_SHORT',
    });
    await expect(sourceEvidence.resolveExactQuote({ quote: 'xx\ud800' })).rejects.toMatchObject({
      code: 'EXACT_QUOTE_TOO_SHORT',
    });
    await expect(sourceEvidence.resolveExactQuote({ quote: 'target' })).rejects.toMatchObject({
      code: 'EXACT_QUOTE_INDEX_UNAVAILABLE',
    });
    await convergeExactQuoteIndex(exactQuoteIndex);
    const readContentObject = vi.spyOn(repository, 'readContentObject');
    const webSourceMetadata = vi.spyOn(repository, 'findWebSourceReadMetadata');
    await expect(sourceEvidence.resolveExactQuote({ quote: 'target' })).resolves.toMatchObject({
      outcome: 'UNIQUE',
      span: { quote: 'target', startUtf8Byte: 7, endUtf8Byte: 13 },
    });
    expect(readContentObject).not.toHaveBeenCalled();
    expect(webSourceMetadata).not.toHaveBeenCalled();
    await expect(sourceEvidence.resolveExactQuote({ quote: '🙂🙃🙂' })).resolves.toMatchObject({
      outcome: 'UNIQUE',
      span: { quote: '🙂🙃🙂', startUtf8Byte: 6, endUtf8Byte: 18 },
    });
    await expect(sourceEvidence.resolveExactQuote({ quote: 'missing' })).resolves.toEqual({ outcome: 'NOT_FOUND' });

    await commitFileFixture(
      sourceEvidence,
      fileCommand('aaaa', {
        importRequestId: 'import-overlap',
        fileOriginId: 'file-origin-overlap',
      }),
    );
    await convergeExactQuoteIndex(exactQuoteIndex);
    await expect(sourceEvidence.resolveExactQuote({ quote: 'aaa' })).resolves.toEqual({ outcome: 'AMBIGUOUS' });
    await commitFileFixture(
      sourceEvidence,
      fileCommand('target target', {
        importRequestId: 'import-duplicate',
        fileOriginId: 'file-origin-duplicate',
      }),
    );
    await convergeExactQuoteIndex(exactQuoteIndex);
    await expect(sourceEvidence.resolveExactQuote({ quote: 'target' })).resolves.toEqual({ outcome: 'AMBIGUOUS' });
  });

  it('counts Unicode scalars and rejects isolated surrogate code units at every position', () => {
    expect(unicodeScalarLength('x😀y')).toBe(3);
    expect(unicodeScalarLength('🙂🙃🙂')).toBe(3);
    for (const invalid of ['x\ud800', '\ud800x', 'x\udc00', 'x\ud800y']) {
      expect(unicodeScalarLength(invalid)).toBeNull();
    }
  });

  it.each([
    { platform: 'darwin' as const, expectedIntermediateStatus: 'done', expectedIntermediateChunks: 2 },
    { platform: 'win32' as const, expectedIntermediateStatus: 'pending', expectedIntermediateChunks: 1 },
  ])('resolves a maximum-length Unicode quote across the 64 KiB index boundary on $platform', async (strategy) => {
    const { database, sourceEvidence, exactQuoteIndex } = harness(strategy.platform);
    const quote = '界'.repeat(2_000);
    const prefix = 'x'.repeat(64 * 1024 - 1_000);
    const content = `${prefix}${quote}tail`;
    await commitFileFixture(sourceEvidence, fileCommand(content));
    const firstClaim = exactQuoteIndex.claimDue(Date.now(), 1)[0]!;
    await exactQuoteIndex.executeClaim(firstClaim, new AbortController().signal);
    const intermediate = database.get<{ status: string; nextOffset: number; chunks: number }>(
      `SELECT status, next_utf8_byte_offset AS nextOffset, next_chunk_ordinal AS chunks
         FROM se_exact_quote_index_work`,
    );
    expect(intermediate).toEqual({
      status: strategy.expectedIntermediateStatus,
      nextOffset: strategy.platform === 'win32' ? 65_535 : Buffer.byteLength(content),
      chunks: strategy.expectedIntermediateChunks,
    });
    await convergeExactQuoteIndex(exactQuoteIndex);

    await expect(sourceEvidence.resolveExactQuote({ quote })).resolves.toMatchObject({
      outcome: 'UNIQUE',
      span: {
        startUtf8Byte: Buffer.byteLength(prefix, 'utf8'),
        endUtf8Byte: Buffer.byteLength(prefix + quote, 'utf8'),
        quote,
      },
    });
  });

  it('does not let case-folded or reordered trigram candidates hide the exact byte match', async () => {
    const { sourceEvidence, exactQuoteIndex } = harness();
    await commitFileFixture(sourceEvidence, fileCommand('abc cba a-b'));
    await commitFileFixture(
      sourceEvidence,
      fileCommand('ABC and a"b', {
        importRequestId: 'import-case-target',
        fileOriginId: 'file-origin-case-target',
      }),
    );
    await convergeExactQuoteIndex(exactQuoteIndex);

    await expect(sourceEvidence.resolveExactQuote({ quote: 'ABC' })).resolves.toMatchObject({
      outcome: 'UNIQUE',
      span: { quote: 'ABC' },
    });
    await expect(sourceEvidence.resolveExactQuote({ quote: 'a"b' })).resolves.toMatchObject({
      outcome: 'UNIQUE',
      span: { quote: 'a"b' },
    });
  });

  it.each([
    { platform: 'darwin' as const, receiptLimit: BASELINE_EXACT_QUOTE_SMALL_BATCH_RECEIPTS },
    { platform: 'win32' as const, receiptLimit: WINDOWS_EXACT_QUOTE_SMALL_BATCH_RECEIPTS },
  ])('coalesces one bounded small-document quantum and converges the same $platform owner backlog', async (strategy) => {
    const { database, sourceEvidence, exactQuoteIndex } = harness(strategy.platform);
    const sourceCount = 160;
    const firstQuantumCount = Math.min(sourceCount, strategy.receiptLimit);
    for (let index = 0; index < sourceCount; index += 1) {
      await commitFileFixture(
        sourceEvidence,
        fileCommand(`small corpus ${index}`, {
          importRequestId: `small-import-${index}`,
          fileOriginId: `small-origin-${index}`,
        }),
      );
    }
    const claim = exactQuoteIndex.claimDue(Date.now(), 1)[0]!;
    await exactQuoteIndex.executeClaim(claim, new AbortController().signal);

    expect(
      database.get<{ pending: number; done: number }>(
        `SELECT COUNT(*) FILTER (WHERE status <> 'done') AS pending,
              COUNT(*) FILTER (WHERE status = 'done') AS done
       FROM se_exact_quote_index_work`,
      ),
    ).toEqual({ pending: sourceCount - firstQuantumCount, done: firstQuantumCount });
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_exact_quote_documents`)?.count).toBe(sourceCount);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_exact_quote_index`)?.count).toBe(firstQuantumCount);
    await convergeExactQuoteIndex(exactQuoteIndex);
    expect(
      database.get<{ pending: number; done: number }>(
        `SELECT COUNT(*) FILTER (WHERE status <> 'done') AS pending,
              COUNT(*) FILTER (WHERE status = 'done') AS done
       FROM se_exact_quote_index_work`,
      ),
    ).toEqual({ pending: 0, done: sourceCount });
    await expect(sourceEvidence.resolveExactQuote({ quote: `corpus ${sourceCount - 1}` })).resolves.toMatchObject({
      outcome: 'UNIQUE',
    });
  });
});
