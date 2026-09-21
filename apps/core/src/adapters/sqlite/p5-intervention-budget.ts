import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';

/** UserControl-owned atomic reservation; callers run this inside the Pack
 * transaction so a failed Pack never consumes an intervention. */
export class SqliteP5InterventionBudget {
  constructor(private readonly db: SqliteDatabase) {}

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
    const existing = this.db.get<{ block_id: string }>('SELECT block_id FROM uc_p5_intervention_reservations WHERE pack_id = ?', input.packId);
    if (existing !== undefined) return existing.block_id === input.blockId;
    const sessionKey = createHash('sha256')
      .update(JSON.stringify([input.agentRegistrationId, input.connectorInstallationId, input.agentSessionGeneration, input.nativeSessionId]))
      .digest('hex');
    const counts = this.db.get<{ session_count: number; day_count: number; week_count: number }>(
      `SELECT
         COUNT(CASE WHEN session_key = ? THEN 1 END) AS session_count,
         COUNT(CASE WHEN reserved_at_ms >= ? THEN 1 END) AS day_count,
         COUNT(CASE WHEN reserved_at_ms >= ? THEN 1 END) AS week_count
       FROM uc_p5_intervention_reservations WHERE user_id = ?`,
      sessionKey,
      input.nowMs - 86_400_000,
      input.nowMs - 7 * 86_400_000,
      input.userId,
    );
    if (counts === undefined || counts.session_count > 0 || counts.day_count > 0 || counts.week_count > 0) return false;
    this.db.run(
      `INSERT INTO uc_p5_intervention_reservations
       (reservation_id, user_id, session_key, pack_id, block_id, target, reserved_at_ms)
       VALUES (?, ?, ?, ?, ?, 'DECISION_SUPPORT_DELIVERY_V1', ?)`,
      randomUUID(),
      input.userId,
      sessionKey,
      input.packId,
      input.blockId,
      input.nowMs,
    );
    return true;
  }
}
