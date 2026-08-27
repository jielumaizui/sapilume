import type { EvidenceSpanRecord } from '../../modules/source-evidence/source-evidence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import { assertEvidenceSpanBatch, type SourceEvidenceSpanWriter } from './source-evidence-span-writer.js';

// Eight bound values per row flow through the adapter's variadic run seam.
// A 32,000-argument call overflows the JavaScript stack before SQLite runs;
// bound each atomic statement to 8,000 arguments.
export const WINDOWS_EVIDENCE_SPAN_INSERT_BATCH_SIZE = 1_000;
const EVIDENCE_SPAN_INSERT_VALUES = '(?, ?, ?, ?, ?, ?, ?, ?)';

/** Windows avoids JSON coercion and stays below SQLite's bound-variable ceiling. */
export class WindowsSourceEvidenceSpanWriter implements SourceEvidenceSpanWriter {
  readonly batchSize = WINDOWS_EVIDENCE_SPAN_INSERT_BATCH_SIZE;

  constructor(private readonly database: SqliteDatabase) {}

  insert(records: readonly EvidenceSpanRecord[]): void {
    assertEvidenceSpanBatch(records, this.batchSize);
    const parameters: SqliteValue[] = [];
    for (const record of records) {
      parameters.push(
        record.evidenceSpanId,
        record.evidenceId,
        record.startUtf8Byte,
        record.endUtf8Byte,
        record.quoteSha256,
        record.lineStart,
        record.lineEnd,
        record.createdAtMs,
      );
    }
    const inserted = this.database.run(
      `INSERT INTO se_evidence_spans (
         evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
         quote_sha256, line_start, line_end, created_at_ms
       )
       VALUES ${Array.from({ length: records.length }, () => EVIDENCE_SPAN_INSERT_VALUES).join(', ')}`,
      ...parameters,
    ).changes;
    if (inserted !== records.length) throw new SourceEvidenceStateCorrupt();
  }
}
