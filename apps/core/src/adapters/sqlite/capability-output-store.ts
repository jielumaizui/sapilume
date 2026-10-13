import type { CapabilityOutputReceipt, CapabilityOutputReceiptPort } from '../../modules/source-evidence/source-capability-output.js';
import type { SqliteDatabase } from './database.js';

export class SqliteCapabilityOutputStore implements CapabilityOutputReceiptPort {
  constructor(private readonly db: SqliteDatabase) {}
  find(executionId: string, nodeId: number): CapabilityOutputReceipt | null {
    const row = this.db.get<{
      sourceId: string;
      sourceRevisionId: string;
      evidenceSpanId: string;
      executionId: string;
      nodeId: number;
      methodVersion: string;
      methodDigest: string;
      inputCutDigest: string;
      inputRefsJson: string;
      createdAtMs: number;
    }>(
      `SELECT source_id AS sourceId, source_revision_id AS sourceRevisionId, evidence_span_id AS evidenceSpanId,
        execution_id AS executionId, node_id AS nodeId, method_version AS methodVersion, method_digest AS methodDigest,
        input_cut_digest AS inputCutDigest, input_refs_json AS inputRefsJson, created_at_ms AS createdAtMs
        FROM se_capability_output_receipts WHERE execution_id = ? AND node_id = ?`,
      executionId,
      nodeId,
    );
    if (row === undefined) return null;
    const { inputRefsJson, ...identity } = row;
    return { ...identity, inputRefs: JSON.parse(inputRefsJson) as CapabilityOutputReceipt['inputRefs'] };
  }
  insert(receipt: CapabilityOutputReceipt): void {
    this.db.run(
      `INSERT INTO se_capability_output_receipts (
      source_id, source_revision_id, evidence_span_id, execution_id, node_id, method_version, method_digest,
      input_cut_digest, input_refs_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      receipt.sourceId,
      receipt.sourceRevisionId,
      receipt.evidenceSpanId,
      receipt.executionId,
      receipt.nodeId,
      receipt.methodVersion,
      receipt.methodDigest,
      receipt.inputCutDigest,
      JSON.stringify(receipt.inputRefs),
      receipt.createdAtMs,
    );
  }
}
