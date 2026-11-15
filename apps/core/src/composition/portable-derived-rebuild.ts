import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteSourceExactQuoteIndexRepository } from '../adapters/sqlite/source-exact-quote-index-repository.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import { BoundedRetryPolicy } from '../support/durable-work/bounded-retry-policy.js';
import type { OwnerWorkParticipant } from '../support/durable-work/owner-work-contract.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { CognitionHiveReadModel } from '../support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import { type ReadModelOwnerChangeInput, ReadModelStore } from '../support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';
import { createSourceExactQuoteIndexComposition } from './source-exact-quote-index-composition.js';

const RECEIPT_BATCH = 1_000;
const CLAIM_LEASE_MS = 60_000;
const MAX_DRAIN_CLAIMS = 500_001;

export interface PortableDerivedRebuildReceipt {
  readonly sourceRows: number;
  readonly cognitionRows: number;
  readonly relationRows: number;
  readonly mocRows: number;
  readonly exactQuoteReceipts: number;
  readonly lexicalReceipts: number;
}

function retryPolicy(): BoundedRetryPolicy {
  return new BoundedRetryPolicy({ maxAttempts: 3, baseDelayMs: 1, jitterRatio: 0 });
}

async function drain(participant: OwnerWorkParticipant, nowMs: number, signal: AbortSignal): Promise<number> {
  let claims = 0;
  while (claims < MAX_DRAIN_CLAIMS) {
    signal.throwIfAborted();
    const wallClockMs = Date.now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(wallClockMs) || wallClockMs < 0) {
      throw new Error('PORTABLE_DERIVED_REBUILD_TIME_INVALID');
    }
    const startedAtMs = Math.max(nowMs, wallClockMs);
    const next = participant.claimDue(startedAtMs, 1);
    if (next.length === 0) return claims;
    if (next.length !== 1) throw new Error('PORTABLE_DERIVED_REBUILD_CLAIM_INVALID');
    await participant.executeClaim(next[0]!, signal);
    signal.throwIfAborted();
    claims += 1;
    await yieldToEventLoop();
    signal.throwIfAborted();
  }
  throw new Error('PORTABLE_DERIVED_REBUILD_DID_NOT_CONVERGE');
}

async function recordTable(
  database: SqliteDatabase,
  store: ReadModelStore,
  table: string,
  idColumn: string,
  createdAtColumn: string,
  signal: AbortSignal,
  mapRow: (row: { readonly id: string; readonly createdAtMs: number }) => ReadModelOwnerChangeInput,
): Promise<number> {
  let after = '';
  let count = 0;
  while (true) {
    signal.throwIfAborted();
    const rows = database.all<{ id: string; createdAtMs: number }>(
      `
      SELECT ${idColumn} AS id, ${createdAtColumn} AS createdAtMs
      FROM ${table} WHERE ${idColumn} > ?
      ORDER BY ${idColumn} COLLATE BINARY LIMIT ?
    `,
      after,
      RECEIPT_BATCH,
    );
    if (rows.length === 0) return count;
    store.recordOwnerChanges(rows.map(mapRow));
    count += rows.length;
    after = rows.at(-1)!.id;
    await yieldToEventLoop();
    signal.throwIfAborted();
  }
}

function assertCurrent(database: SqliteDatabase, store: ReadModelStore): void {
  for (const space of ['sources', 'workshop', 'hive', 'garden'] as const) {
    const status = store.status(space);
    if (status.readiness !== 'CURRENT' || status.backlogCount !== 0 || status.ownerWatermark !== status.latestWrittenOwnerWatermark) {
      throw new Error('PORTABLE_READ_MODEL_REBUILD_INCOMPLETE');
    }
  }
  if (database.get<{ count: number }>('SELECT COUNT(*) AS count FROM app_cognition_vector_generations')?.count !== 0) {
    throw new Error('PORTABLE_VECTOR_GENERATION_MUST_BE_ABSENT');
  }
}

/** Reopens the existing disposable projections and proves they are still exact-current. */
export function verifyPortableDerivedState(database: SqliteDatabase): void {
  const readModels = new ReadModelStore(database);
  const exactQuotes = new SqliteSourceExactQuoteIndexRepository(database);
  const lexical = new SqliteCognitionLexicalStore(database);
  if (exactQuotes.readiness() !== 'CURRENT' || !lexical.projectionStatus().isCurrent) {
    throw new Error('PORTABLE_FTS_REBUILD_INCOMPLETE');
  }
  assertCurrent(database, readModels);
}

/** Rebuilds only disposable consumers from restored canonical owners; it performs no remote work. */
export async function rebuildPortableDerivedState(
  database: SqliteDatabase,
  rebuiltAtMs: number,
  publication: ReadModelPublicationStrategy,
  signal: AbortSignal,
): Promise<PortableDerivedRebuildReceipt> {
  signal.throwIfAborted();
  const readModels = new ReadModelStore(database);
  const cognition = new SqliteCognitionRepository(database, readModels);
  const exactQuoteIndex = createSourceExactQuoteIndexComposition(database);
  const exactQuotes = exactQuoteIndex.repository;
  const lexical = new SqliteCognitionLexicalStore(database);
  const policy = retryPolicy();
  const sourceRows = await recordTable(database, readModels, 'se_sources', 'source_id', 'created_at_ms', signal, ({ id, createdAtMs }) => ({
    space: 'sources',
    ownerKind: 'SOURCE',
    ownerObjectId: id,
    dueAtMs: rebuiltAtMs,
    createdAtMs: Math.max(createdAtMs, rebuiltAtMs),
    summaryDelta:
      database.get(
        `SELECT 1 FROM se_sources AS source WHERE source_id = ? AND lifecycle_state = 'ACTIVE'
      AND EXISTS (SELECT 1 FROM se_source_revisions WHERE source_id = source.source_id)`,
        id,
      ) === undefined
        ? 0
        : 1,
  }));
  const cognitionRows = await recordTable(database, readModels, 'cg_cognitions', 'cognition_id', 'created_at_ms', signal, ({ id, createdAtMs }) => ({
    space: 'hive',
    ownerKind: 'COGNITION',
    ownerObjectId: id,
    dueAtMs: rebuiltAtMs,
    createdAtMs: Math.max(createdAtMs, rebuiltAtMs),
    summaryDelta: 0,
  }));
  const relationRows = await recordTable(database, readModels, 'cg_relations', 'relation_id', 'created_at_ms', signal, ({ id, createdAtMs }) => ({
    space: 'hive',
    ownerKind: 'RELATION',
    ownerObjectId: id,
    dueAtMs: rebuiltAtMs,
    createdAtMs: Math.max(createdAtMs, rebuiltAtMs),
    summaryDelta: 0,
  }));
  const topicRows = await recordTable(database, readModels, 'cg_topics', 'topic_id', 'created_at_ms', signal, ({ id, createdAtMs }) => ({
    space: 'hive',
    ownerKind: 'MOC_TOPIC',
    ownerObjectId: id,
    dueAtMs: rebuiltAtMs,
    createdAtMs: Math.max(createdAtMs, rebuiltAtMs),
    summaryDelta: 0,
  }));
  const collectionRows = await recordTable(database, readModels, 'cg_collections', 'collection_id', 'created_at_ms', signal, ({ id, createdAtMs }) => ({
    space: 'hive',
    ownerKind: 'MOC_COLLECTION',
    ownerObjectId: id,
    dueAtMs: rebuiltAtMs,
    createdAtMs: Math.max(createdAtMs, rebuiltAtMs),
    summaryDelta: 0,
  }));
  await recordTable(database, readModels, 'cg_cognitions', 'cognition_id', 'created_at_ms', signal, ({ id, createdAtMs }) => ({
    space: 'garden',
    ownerKind: 'COGNITION',
    ownerObjectId: id,
    dueAtMs: rebuiltAtMs,
    createdAtMs: Math.max(createdAtMs, rebuiltAtMs),
    summaryDelta: 0,
  }));

  let exactQuoteReceipts = 0;
  let afterEvidenceId = '';
  while (true) {
    signal.throwIfAborted();
    const evidenceBatch = database.all<{ evidenceId: string; sourceRevisionId: string; createdAtMs: number }>(
      `
      SELECT evidence_id AS evidenceId, source_revision_id AS sourceRevisionId,
             created_at_ms AS createdAtMs
      FROM se_evidence WHERE evidence_id > ?
      ORDER BY evidence_id COLLATE BINARY LIMIT ?
    `,
      afterEvidenceId,
      RECEIPT_BATCH,
    );
    if (evidenceBatch.length === 0) break;
    database.transaction(() => {
      for (const row of evidenceBatch)
        exactQuotes.recordWork({
          ...row,
          createdAtMs: Math.max(row.createdAtMs, rebuiltAtMs),
        });
    });
    exactQuoteReceipts += evidenceBatch.length;
    afterEvidenceId = evidenceBatch.at(-1)!.evidenceId;
    await yieldToEventLoop();
    signal.throwIfAborted();
  }

  let lexicalReceipts = 0;
  for (const count of lexical.rebuildPages(function* () {
    let afterRevisionId = '';
    while (true) {
      signal.throwIfAborted();
      const page = database.all<{ revisionId: string; cognitionId: string }>(
        `
        SELECT cognition.current_revision_id AS revisionId, cognition.cognition_id AS cognitionId
        FROM cg_cognitions AS cognition
        JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
        WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
          AND cognition.current_revision_id > ?
        ORDER BY cognition.current_revision_id COLLATE BINARY LIMIT ?
      `,
        afterRevisionId,
        RECEIPT_BATCH,
      );
      if (page.length === 0) return;
      yield page;
      afterRevisionId = page.at(-1)!.revisionId;
    }
  }, rebuiltAtMs)) {
    lexicalReceipts = count;
    await yieldToEventLoop();
    signal.throwIfAborted();
  }

  const exactWork = new SourceExactQuoteIndexWork({
    repository: exactQuotes,
    execution: exactQuoteIndex.execution,
    retryPolicy: policy,
    claimLeaseMs: CLAIM_LEASE_MS,
  });
  const lexicalWork = new CognitionLexicalIndex({
    store: lexical,
    projectionSource: () => cognition,
    retryPolicy: policy,
    claimLeaseMs: CLAIM_LEASE_MS,
  });
  const readModelWork = new ReadModelMaintenance({
    store: readModels,
    sources: new SourceLibraryReadModel(database, publication.sourceSelection),
    workshop: new CognitionWorkshopReadModel(database),
    hive: new CognitionHiveReadModel(database, publication.hiveCellWrite),
    moc: new CognitionMocReadModel(database),
    garden: new GardenSummaryReadModel(database),
    needsAttention: new NeedsAttention(database),
    retryPolicy: policy,
    claimLeaseMs: CLAIM_LEASE_MS,
    receiptBatchLimits: publication.receiptBatchLimits,
  });
  await drain(exactWork, rebuiltAtMs, signal);
  signal.throwIfAborted();
  await lexicalWork.drainRebuild(rebuiltAtMs, signal);
  signal.throwIfAborted();
  await drain(readModelWork, rebuiltAtMs, signal);
  signal.throwIfAborted();
  verifyPortableDerivedState(database);
  return Object.freeze({
    sourceRows,
    cognitionRows,
    relationRows,
    mocRows: topicRows + collectionRows,
    exactQuoteReceipts,
    lexicalReceipts,
  });
}
