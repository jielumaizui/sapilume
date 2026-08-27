import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import type { ReadModelStore } from '../support/read-models/read-model-store.js';
import { createSourceEvidenceSpanWriter } from './source-evidence-span-writer-composition.js';
import { createSourceExactQuoteIndexComposition, type SourceExactQuoteIndexComposition } from './source-exact-quote-index-composition.js';

export interface SourceEvidencePersistenceComposition {
  readonly repository: SqliteSourceEvidenceRepository;
  readonly exactQuoteIndex: SourceExactQuoteIndexComposition;
}

/** Composes the one SourceEvidence SQLite repository from explicit persistence strategies. */
export function createSourceEvidencePersistenceComposition(
  database: SqliteDatabase,
  readModels: ReadModelStore,
  platform: NodeJS.Platform = process.platform,
): SourceEvidencePersistenceComposition {
  const exactQuoteIndex = createSourceExactQuoteIndexComposition(database, platform);
  const evidenceSpanWriter = createSourceEvidenceSpanWriter(database, platform);
  const repository = new SqliteSourceEvidenceRepository(database, readModels, exactQuoteIndex.repository, evidenceSpanWriter);
  return { repository, exactQuoteIndex };
}
