import type { EvidenceSpanRecord } from '../../modules/source-evidence/source-evidence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { SqliteDatabase } from './database.js';

export const BASELINE_EVIDENCE_SPAN_INSERT_BATCH_SIZE = 1_000;

export interface SourceEvidenceSpanWriter {
  readonly batchSize: number;
  insert(records: readonly EvidenceSpanRecord[]): void;
}

export function assertEvidenceSpanBatch(records: readonly EvidenceSpanRecord[], batchSize: number): void {
  if (records.length < 1 || records.length > batchSize) throw new SourceEvidenceStateCorrupt();
}

/** Baseline JSON-table write preserves the established non-Windows SQL path. */
export class BaselineSourceEvidenceSpanWriter implements SourceEvidenceSpanWriter {
  readonly batchSize = BASELINE_EVIDENCE_SPAN_INSERT_BATCH_SIZE;

  constructor(private readonly database: SqliteDatabase) {}

  insert(records: readonly EvidenceSpanRecord[]): void {
    assertEvidenceSpanBatch(records, this.batchSize);
    const inserted = this.database.run(
      `INSERT INTO se_evidence_spans (
         evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
         quote_sha256, line_start, line_end, created_at_ms
       )
       SELECT
         json_extract(value, '$[0]'), json_extract(value, '$[1]'),
         json_extract(value, '$[2]'), json_extract(value, '$[3]'),
         json_extract(value, '$[4]'), json_extract(value, '$[5]'),
         json_extract(value, '$[6]'), json_extract(value, '$[7]')
       FROM json_each(?)`,
      JSON.stringify(
        records.map((record) => [
          record.evidenceSpanId,
          record.evidenceId,
          record.startUtf8Byte,
          record.endUtf8Byte,
          record.quoteSha256,
          record.lineStart,
          record.lineEnd,
          record.createdAtMs,
        ]),
      ),
    ).changes;
    if (inserted !== records.length) throw new SourceEvidenceStateCorrupt();
  }
}
