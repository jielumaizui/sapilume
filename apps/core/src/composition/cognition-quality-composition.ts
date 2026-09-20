import { SqliteCognitionQualityStore } from '../adapters/sqlite/cognition-quality-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { CognitionQuality } from '../modules/cognition/cognition-quality.js';
import type { ReadModelStore } from '../support/read-models/read-model-store.js';

export function buildCognitionQuality(database: SqliteDatabase, readModelStore: ReadModelStore, claimLeaseMs: number): CognitionQuality {
  return new CognitionQuality({ repository: new SqliteCognitionQualityStore(database, readModelStore), claimLeaseMs });
}
