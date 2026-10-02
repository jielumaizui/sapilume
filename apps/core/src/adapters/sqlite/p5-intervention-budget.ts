import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { AutonomyPolicy } from '../../modules/user-control/autonomy-policy.js';

/** UserControl-owned atomic reservation; callers run this inside the Pack
 * transaction so a failed Pack never consumes an intervention. */
export class SqliteP5InterventionBudget {
  private readonly autonomy: AutonomyPolicy;
  constructor(private readonly db: SqliteDatabase) {
    this.autonomy = new AutonomyPolicy(new SqliteConfigurationRepository(db));
  }

  private reserveSubject(input: {
    readonly userId: string;
    readonly sessionKey: string;
    readonly subjectId: string;
    readonly blockId: string;
    readonly target: 'DECISION_SUPPORT_DELIVERY_V1' | 'JUDGMENT_REVIEW_V1';
    readonly nowMs: number;
  }): { readonly reserved: boolean; readonly nextEligibleAtMs: number } {
    const existing = this.db.get<{ block_id: string }>('SELECT block_id FROM uc_p5_intervention_reservations WHERE subject_id = ?', input.subjectId);
    if (existing !== undefined) return { reserved: existing.block_id === input.blockId, nextEligibleAtMs: input.nowMs };
    if (input.target === 'JUDGMENT_REVIEW_V1' && this.autonomy.readEffective().envelope?.dailyProactiveQuestions === 0)
      return { reserved: false, nextEligibleAtMs: input.nowMs + 5 * 60_000 };
    const counts = this.db.get<{ session_count: number; day_until: number | null; week_until: number | null }>(
      `SELECT COUNT(CASE WHEN session_key = ? THEN 1 END) AS session_count,
              MAX(CASE WHEN reserved_at_ms >= ? THEN reserved_at_ms + 86400000 END) AS day_until,
              MAX(CASE WHEN reserved_at_ms >= ? THEN reserved_at_ms + 604800000 END) AS week_until
       FROM uc_p5_intervention_reservations WHERE user_id = ?`,
      input.sessionKey,
      input.nowMs - 86_400_000,
      input.nowMs - 7 * 86_400_000,
      input.userId,
    );
    if (counts === undefined || counts.session_count > 0 || counts.day_until !== null || counts.week_until !== null) {
      return { reserved: false, nextEligibleAtMs: Math.max(input.nowMs + 5 * 60_000, counts?.day_until ?? 0, counts?.week_until ?? 0) };
    }
    this.db.run(
      `INSERT INTO uc_p5_intervention_reservations
       (reservation_id, user_id, session_key, subject_id, block_id, target, reserved_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.userId,
      input.sessionKey,
      input.subjectId,
      input.blockId,
      input.target,
      input.nowMs,
    );
    return { reserved: true, nextEligibleAtMs: input.nowMs };
  }

  reserve(input: {
    readonly userId: string;
    readonly agentRegistrationId: string;
    readonly connectorInstallationId: string;
    readonly agentSessionGeneration: number;
    readonly nativeSessionId: string;
    readonly packId: string;
    readonly blockId: string;
    readonly nowMs: number;
  }): boolean {
    const sessionKey = createHash('sha256')
      .update(JSON.stringify([input.agentRegistrationId, input.connectorInstallationId, input.agentSessionGeneration, input.nativeSessionId]))
      .digest('hex');
    return this.reserveSubject({
      userId: input.userId,
      sessionKey,
      subjectId: input.packId,
      blockId: input.blockId,
      target: 'DECISION_SUPPORT_DELIVERY_V1',
      nowMs: input.nowMs,
    }).reserved;
  }

  reserveReview(input: {
    readonly userId: string;
    readonly sessionId: string;
    readonly opportunityId: string;
    readonly generation: number;
    readonly nowMs: number;
  }): {
    readonly reserved: boolean;
    readonly nextEligibleAtMs: number;
  } {
    const subjectId = `${input.opportunityId}:${input.generation}`;
    const blockId = createHash('sha256').update(subjectId).digest('hex');
    const sessionKey = createHash('sha256')
      .update(JSON.stringify(['WORKSHOP', input.sessionId]))
      .digest('hex');
    return this.reserveSubject({ userId: input.userId, sessionKey, subjectId, blockId, target: 'JUDGMENT_REVIEW_V1', nowMs: input.nowMs });
  }
}
