import { BaselineSourceEvidenceSpanWriter, type SourceEvidenceSpanWriter } from '../adapters/sqlite/source-evidence-span-writer.js';
import { WindowsSourceEvidenceSpanWriter } from '../adapters/sqlite/windows-source-evidence-span-writer.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';

/** The only platform selection point for Source evidence-span persistence. */
export function createSourceEvidenceSpanWriter(database: SqliteDatabase, platform: NodeJS.Platform = process.platform): SourceEvidenceSpanWriter {
  return platform === 'win32' ? new WindowsSourceEvidenceSpanWriter(database) : new BaselineSourceEvidenceSpanWriter(database);
}
