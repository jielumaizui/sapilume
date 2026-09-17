import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type {
  CognitionModelAttemptInsert,
  CognitionModelAttemptSettlement,
  CognitionModelAttemptSummary,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';

export function insertCognitionModelAttempt(db: SqliteDatabase, record: CognitionModelAttemptInsert): void {
  const changed = db.run(
    `INSERT INTO cg_model_attempt_facts
     (attempt_id, operation_id, model_call_id, round_no, ordinal, state,
      profile_id, profile_generation, destination_fingerprint, sent_at_ms)
     VALUES (?, ?, ?, ?, ?, 'SENT', ?, ?, ?, ?)`,
    record.attemptId,
    record.operationId,
    record.modelCallId,
    record.roundNo,
    record.ordinal,
    record.profileId,
    record.profileGeneration,
    record.destinationFingerprint,
    record.sentAtMs,
  );
  if (changed.changes !== 1) throw new CognitionStateCorrupt();
}

export function settleCognitionModelAttempt(db: SqliteDatabase, attemptId: string, settlement: CognitionModelAttemptSettlement): void {
  const changed = db.run(
    `UPDATE cg_model_attempt_facts
     SET state = ?, response_model_id = ?, input_tokens = ?, output_tokens = ?,
         latency_ms = ?, error_code = ?, settled_at_ms = ?
     WHERE attempt_id = ? AND state = 'SENT'`,
    settlement.state,
    settlement.responseModelId,
    settlement.inputTokens,
    settlement.outputTokens,
    settlement.latencyMs,
    settlement.errorCode,
    settlement.settledAtMs,
    attemptId,
  );
  if (changed.changes !== 1) throw new CognitionStateCorrupt();
}

export function cognitionModelAttemptSummary(db: SqliteDatabase, modelCallId: string): CognitionModelAttemptSummary {
  const attempts = db.all<{ state: string; input_tokens: number | null; output_tokens: number | null }>(
    `SELECT state, input_tokens, output_tokens FROM cg_model_attempt_facts
     WHERE model_call_id = ? ORDER BY ordinal`,
    modelCallId,
  );
  const knownInput = attempts.map((attempt) => attempt.input_tokens).filter((value) => value !== null);
  const knownOutput = attempts.map((attempt) => attempt.output_tokens).filter((value) => value !== null);
  const complete =
    attempts.length > 0 &&
    attempts.every((attempt) => attempt.state !== 'SENT' && attempt.state !== 'UNKNOWN' && attempt.input_tokens !== null && attempt.output_tokens !== null);
  return {
    attempts: attempts.length,
    inputTokens: knownInput.length === 0 ? null : knownInput.reduce((sum, value) => sum + value, 0),
    outputTokens: knownOutput.length === 0 ? null : knownOutput.reduce((sum, value) => sum + value, 0),
    completeness: complete ? 'COMPLETE' : knownInput.length + knownOutput.length > 0 ? 'PARTIAL' : 'UNAVAILABLE',
  };
}

export function hasUnsettledCognitionModelRound(db: SqliteDatabase, operationId: string): boolean {
  return (
    db.get(
      `SELECT 1 FROM cg_model_attempt_facts AS attempt
     LEFT JOIN cg_model_calls AS call ON call.model_call_id = attempt.model_call_id
     WHERE attempt.operation_id = ? AND call.model_call_id IS NULL LIMIT 1`,
      operationId,
    ) !== undefined
  );
}
