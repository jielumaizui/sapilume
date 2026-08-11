import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { SqliteDataLifecycleRepository } from '../src/adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../src/adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { DataLifecycle } from '../src/modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../src/modules/source-evidence/source-evidence.js';
import type { SourceFileImportCommit } from '../src/modules/source-evidence/source-evidence-contract.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';

const SOURCE_OWNER_TABLES = [
  ['se_sources', 'source_id'],
  ['se_source_organizations', 'source_id'],
  ['se_content_objects', 'content_id'],
  ['se_source_revisions', 'source_revision_id'],
  ['se_evidence', 'evidence_id'],
  ['se_evidence_spans', 'evidence_span_id'],
  ['se_import_receipts', 'import_request_id'],
] as const;

export function canonicalSourceOwnerDigest(database: ReturnType<typeof openDatabase>): string {
  const digest = createHash('sha256');
  for (const [table, orderBy] of SOURCE_OWNER_TABLES) {
    digest.update(`${table}\n`);
    for (const row of database.iterate<Record<string, unknown>>(
      `SELECT * FROM ${table} ORDER BY ${orderBy}`,
    )) {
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
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)),
      new DataLifecycle(new SqliteDataLifecycleRepository(database)),
    );
    const quote = 'unique exact quote ζeta';
    const repeatedQuote = 'repeated exact quote λambda';
    let quoteSource: SourceFileImportCommit | null = null;
    for (let batchStart = 0; batchStart < count; batchStart += 1_000) {
      const prepared = await Promise.all(Array.from(
        { length: Math.min(1_000, count - batchStart) },
        (_, offset) => {
          const index = batchStart + offset;
          const bytes = Buffer.from(index === 0
            ? `${quote} corpus; ${repeatedQuote}; separator; ${repeatedQuote}`
            : `corpus item ${index}`);
          const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
          return sourceEvidence.prepareFileIngestion({
            importRequestId: `corpus-import-${index}`,
            fileOriginId: `corpus-origin-${index}`,
            userId: 'user-1',
            mode: 'IMPORT_ONLY',
            displayName: `corpus-${index}.txt`,
            permissionGeneration: 1,
            originalSha256: sha256,
            canonicalSha256: sha256,
            canonicalBytes: bytes,
            target: null,
            receivedAtMs: index + 100,
          });
        },
      ));
      sourceEvidence.transact(() => {
        for (let offset = 0; offset < prepared.length; offset += 1) {
          const committed = sourceEvidence.commitPreparedFile(prepared[offset]!);
          if (batchStart + offset === 0) quoteSource = committed;
        }
      });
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
