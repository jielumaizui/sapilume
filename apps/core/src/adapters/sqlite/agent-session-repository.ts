import type { SqliteDatabase } from './database.js';

export interface AgentSessionRecord {
  readonly agentSessionId: string;
  readonly agentRegistrationId: string;
  readonly generation: number;
  readonly nativeSessionsLastSeen: Record<string, number>;
  readonly closed: boolean;
}

interface AgentSessionRow {
  agent_session_id: string;
  agent_registration_id: string;
  generation: number;
  native_sessions_last_seen: string;
  closed_at_ms: number | null;
}

export class AgentSessionStateCorrupt extends Error {
  readonly code = 'AGENT_SESSION_STATE_CORRUPT';

  constructor() {
    super('The authoritative AgentSession state is missing or invalid');
    this.name = 'AgentSessionStateCorrupt';
  }
}

/**
 * SQLite adapter for LocalAgentGateway session state; it only touches lag_*
 * tables. Generations are per registration; at most one is open at a time
 * (enforced by the partial unique index from migration 0006).
 */
export class SqliteAgentSessionRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /** Core restart bumps the epoch: every open generation closes. */
  closeAllOpen(): void {
    this.db.run(
      'UPDATE lag_agent_sessions SET closed_at_ms = ? WHERE closed_at_ms IS NULL',
      Date.now(),
    );
  }

  closeOpen(agentRegistrationId: string): void {
    this.db.run(
      'UPDATE lag_agent_sessions SET closed_at_ms = ? WHERE agent_registration_id = ? AND closed_at_ms IS NULL',
      Date.now(),
      agentRegistrationId,
    );
  }

  findOpen(agentRegistrationId: string): AgentSessionRecord | null {
    const row = this.db.get<AgentSessionRow>(
      `SELECT agent_session_id, agent_registration_id, generation, native_sessions_last_seen, closed_at_ms
       FROM lag_agent_sessions
       WHERE agent_registration_id = ? AND closed_at_ms IS NULL`,
      agentRegistrationId,
    );
    return row === undefined ? null : this.toRecord(row);
  }

  openNext(agentRegistrationId: string, agentSessionId: string): AgentSessionRecord {
    const latest = this.db.get<{ generation: number }>(
      `SELECT generation FROM lag_agent_sessions
       WHERE agent_registration_id = ? ORDER BY generation DESC LIMIT 1`,
      agentRegistrationId,
    );
    const generation = (latest?.generation ?? 0) + 1;
    this.db.run(
      `INSERT INTO lag_agent_sessions
         (agent_session_id, agent_registration_id, generation, native_sessions_last_seen, created_at_ms)
       VALUES (?, ?, ?, '{}', ?)`,
      agentSessionId,
      agentRegistrationId,
      generation,
      Date.now(),
    );
    const created = this.findOpen(agentRegistrationId);
    if (created === null || created.generation !== generation) {
      throw new AgentSessionStateCorrupt();
    }
    return created;
  }

  recordNativeSession(agentSessionId: string, nativeSessionId: string): void {
    const row = this.db.get<AgentSessionRow>(
      `SELECT agent_session_id, agent_registration_id, generation, native_sessions_last_seen, closed_at_ms
       FROM lag_agent_sessions WHERE agent_session_id = ?`,
      agentSessionId,
    );
    if (row === undefined || row.closed_at_ms !== null) {
      throw new AgentSessionStateCorrupt();
    }
    const lastSeen = this.parseLastSeen(row.native_sessions_last_seen);
    lastSeen[nativeSessionId] = Date.now();
    this.db.run(
      'UPDATE lag_agent_sessions SET native_sessions_last_seen = ? WHERE agent_session_id = ?',
      JSON.stringify(lastSeen),
      agentSessionId,
    );
  }

  private toRecord(row: AgentSessionRow): AgentSessionRecord {
    return {
      agentSessionId: row.agent_session_id,
      agentRegistrationId: row.agent_registration_id,
      generation: row.generation,
      nativeSessionsLastSeen: this.parseLastSeen(row.native_sessions_last_seen),
      closed: row.closed_at_ms !== null,
    };
  }

  private parseLastSeen(raw: string): Record<string, number> {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new AgentSessionStateCorrupt();
    }
    return parsed as Record<string, number>;
  }
}
