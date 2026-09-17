import type { ContextRepository } from '../../modules/context/context-contract.js';
import type { SqliteDatabase } from './database.js';

export class SqliteContextModelCallFacts {
  constructor(private readonly db: SqliteDatabase) {}

  sent(input: Parameters<ContextRepository['modelCallSent']>[0]): void {
    this.db.run(
      `INSERT INTO ct_model_call_facts (
         fact_id, subject_kind, subject_id, call_kind, ordinal, profile_id,
         profile_generation, destination_fingerprint, state, sent_at_ms, expires_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SENT', ?, ?)`,
      input.factId,
      input.subjectKind,
      input.subjectId,
      input.callKind,
      input.ordinal,
      input.profile.profileId,
      input.profile.profileGeneration,
      input.profile.destinationFingerprint,
      input.sentAtMs,
      input.expiresAtMs,
    );
  }

  settled(input: Parameters<ContextRepository['modelCallSettled']>[0]): void {
    if (
      this.db.run(
        `UPDATE ct_model_call_facts SET state = ?, input_tokens = ?, output_tokens = ?,
           latency_ms = ?, error_code = ?, settled_at_ms = ?
         WHERE fact_id = ? AND state = 'SENT'`,
        input.state,
        input.inputTokens,
        input.outputTokens,
        input.latencyMs,
        input.errorCode,
        input.settledAtMs,
        input.factId,
      ).changes !== 1
    )
      throw new Error('CONTEXT_MODEL_FACT_NOT_SENT');
  }

  recoverInterrupted(nowMs: number): number {
    return this.db.run(
      `UPDATE ct_model_call_facts SET state = 'UNKNOWN', error_code = 'UNKNOWN_ATTEMPT',
         settled_at_ms = ? WHERE state = 'SENT'`,
      nowMs,
    ).changes;
  }

  purgeExpired(nowMs: number, limit: number): number {
    return this.db.run(
      `DELETE FROM ct_model_call_facts WHERE fact_id IN
         (SELECT fact_id FROM ct_model_call_facts WHERE expires_at_ms <= ?
          ORDER BY expires_at_ms, fact_id LIMIT ?)`,
      nowMs,
      limit,
    ).changes;
  }
}
