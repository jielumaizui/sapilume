import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { SqliteDataLifecycleRepository } from '../src/adapters/sqlite/data-lifecycle-repository.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { openDatabase } from '../src/composition/database-platform-policy.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { createSourceEvidencePersistenceComposition } from '../src/composition/source-evidence-persistence-composition.js';
import { createSourceExactQuoteIndexComposition } from '../src/composition/source-exact-quote-index-composition.js';
import { DataLifecycle } from '../src/modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../src/modules/source-evidence/source-evidence.js';
import type { SourceFileImportCommit } from '../src/modules/source-evidence/source-evidence-contract.js';
import { SourceExactQuoteIndexWork } from '../src/modules/source-evidence/source-exact-quote-index-work.js';
import { NeedsAttention } from '../src/support/needs-attention.js';
import { CognitionHiveReadModel } from '../src/support/read-models/cognition-hive-read-model.js';
import { CognitionMocReadModel } from '../src/support/read-models/cognition-moc-read-model.js';
import { CognitionWorkshopReadModel } from '../src/support/read-models/cognition-workshop-read-model.js';
import { GardenSummaryReadModel } from '../src/support/read-models/garden-summary-read-model.js';
import { ReadModelMaintenance } from '../src/support/read-models/read-model-maintenance.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../src/support/read-models/source-library-read-model.js';

const SOURCE_OWNER_TABLES = [
  ['se_sources', 'source_id'],
  ['se_source_organizations', 'source_id'],
  ['se_content_objects', 'content_id'],
  ['se_source_revisions', 'source_revision_id'],
  ['se_evidence', 'evidence_id'],
  ['se_evidence_spans', 'evidence_span_id'],
  ['se_import_receipts', 'import_request_id'],
] as const;
const MAX_SOURCE_DERIVATION_CLAIMS = 500_001;

export function canonicalSourceOwnerDigest(database: ReturnType<typeof openDatabase>): string {
  const digest = createHash('sha256');
  for (const [table, orderBy] of SOURCE_OWNER_TABLES) {
    digest.update(`${table}\n`);
    for (const row of database.iterate<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY ${orderBy}`)) {
      digest.update(JSON.stringify(row));
      digest.update('\n');
    }
  }
  return `sha256:${digest.digest('hex')}`;
}

export async function buildCanonicalSourceCorpus(
  dataDir: string,
  count: number,
): Promise<{
  readonly quote: string;
  readonly repeatedQuote: string;
  readonly quoteSource: SourceFileImportCommit;
  readonly ownerDigest: string;
}> {
  const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  try {
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    const readModels = new ReadModelStore(database);
    const sourcePersistence = createSourceEvidencePersistenceComposition(database, readModels);
    const sourceEvidence = new SourceEvidence(sourcePersistence.repository, new DataLifecycle(new SqliteDataLifecycleRepository(database, readModels)));
    const quote = 'unique exact quote ζeta';
    const repeatedQuote = 'repeated exact quote λambda';
    let quoteSource: SourceFileImportCommit | null = null;
    for (let batchStart = 0; batchStart < count; batchStart += 1_000) {
      const prepared = await Promise.all(
        Array.from({ length: Math.min(1_000, count - batchStart) }, (_, offset) => {
          const index = batchStart + offset;
          const bytes = Buffer.from(index === 0 ? `${quote} corpus; ${repeatedQuote}; separator; ${repeatedQuote}` : `corpus item ${index}`);
          return sourceEvidence.prepareFileIngestion({
            importRequestId: `corpus-import-${index}`,
            fileOriginId: `corpus-origin-${index}`,
            userId: 'user-1',
            mode: 'IMPORT_ONLY',
            displayName: `corpus-${index}.txt`,
            permissionGeneration: 1,
            fileName: `corpus-${index}.txt`,
            declaredMimeType: 'text/plain',
            originalBytes: bytes,
            target: null,
            receivedAtMs: index + 100,
          });
        }),
      );
      sourceEvidence.transact(() => {
        for (let offset = 0; offset < prepared.length; offset += 1) {
          const committed = sourceEvidence.commitPreparedFile(prepared[offset]!);
          if (batchStart + offset === 0) quoteSource = committed;
        }
      });
      // Fixture preparation has no running Core publication owner. Settle its
      // WAL at the existing batch cut, outside every measured performance stage.
      database.checkpointWriteAheadLog();
    }
    if (database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count !== count) {
      throw new Error('canonical Source performance corpus is incomplete');
    }
    if (quoteSource === null) throw new Error('quote fixture was not created');
    return { quote, repeatedQuote, quoteSource, ownerDigest: canonicalSourceOwnerDigest(database) };
  } finally {
    database.close();
  }
}

/**
 * Prepares one derived owner while leaving the other owner's receipts intact.
 * The performance gate uses the real production owner classes and tables; it
 * never seeds a final projection or introduces a test-only production entry.
 */
export async function convergeCanonicalSourceDerivation(dataDir: string, target: 'exact-quote' | 'sources'): Promise<void> {
  const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  try {
    const store = new ReadModelStore(database);
    const exactQuoteIndex = createSourceExactQuoteIndexComposition(database);
    const owner =
      target === 'exact-quote'
        ? new SourceExactQuoteIndexWork({
            repository: exactQuoteIndex.repository,
            execution: exactQuoteIndex.execution,
            retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
            claimLeaseMs: 60_000,
          })
        : new ReadModelMaintenance({
            store,
            sources: new SourceLibraryReadModel(database),
            workshop: new CognitionWorkshopReadModel(database),
            hive: new CognitionHiveReadModel(database),
            moc: new CognitionMocReadModel(database),
            garden: new GardenSummaryReadModel(database),
            needsAttention: new NeedsAttention(database),
            retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
            claimLeaseMs: 60_000,
          });
    const signal = new AbortController().signal;
    for (let claimCount = 0; claimCount < MAX_SOURCE_DERIVATION_CLAIMS; claimCount += 1) {
      const claim = owner.claimDue(Date.now(), 1)[0];
      if (claim === undefined) return;
      await owner.executeClaim(claim, signal);
      database.checkpointWriteAheadLog();
    }
    throw new Error('SOURCE_PERFORMANCE_DERIVATION_DID_NOT_CONVERGE');
  } finally {
    database.close();
  }
}
