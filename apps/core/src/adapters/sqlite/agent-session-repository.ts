import type { SqliteDatabase } from './database.js';
import { config } from '../../config.js';

export interface AgentSessionRecord {
  readonly agentSessionId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly generation: number;
  /** Native Codex sessions observed in this still-open core epoch. */
  readonly activeNativeSessionIds: readonly string[];
  readonly closed: boolean;
}

interface AgentSessionRow {
  agent_session_id: string;
  agent_registration_id: string;
  connector_installation_id: string | null;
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
  constructor(
    private readonly db: SqliteDatabase,
    private readonly maxTrackedNativeSessions: number =
      config.agentNativeSessionMaxTracked.value,
  ) {}

  /** Core restart bumps the epoch: every open generation closes. */
  closeAllOpen(): void {
    this.db.run(
      'UPDATE lag_agent_sessions SET closed_at_ms = ? WHERE closed_at_ms IS NULL',
      Date.now(),
    );
    this.pruneClosedHistory();
  }

  closeOpen(agentRegistrationId: string): void {
    this.db.run(
      'UPDATE lag_agent_sessions SET closed_at_ms = ? WHERE agent_registration_id = ? AND closed_at_ms IS NULL',
      Date.now(),
      agentRegistrationId,
    );
    this.pruneClosedHistory(agentRegistrationId);
  }

  findOpen(agentRegistrationId: string): AgentSessionRecord | null {
    const row = this.db.get<AgentSessionRow>(
      `SELECT agent_session_id, agent_registration_id, connector_installation_id,
              generation, native_sessions_last_seen, closed_at_ms
       FROM lag_agent_sessions
       WHERE agent_registration_id = ? AND closed_at_ms IS NULL`,
      agentRegistrationId,
    );
    return row === undefined ? null : this.toRecord(row);
  }

  openNext(
    agentRegistrationId: string,
    connectorInstallationId: string,
    agentSessionId: string,
    nativeSessionId: string,
  ): AgentSessionRecord {
    const latest = this.db.get<{ generation: number }>(
      `SELECT generation FROM lag_agent_sessions
       WHERE agent_registration_id = ? ORDER BY generation DESC LIMIT 1`,
      agentRegistrationId,
    );
    const generation = (latest?.generation ?? 0) + 1;
    this.db.run(
      `INSERT INTO lag_agent_sessions
         (agent_session_id, agent_registration_id, connector_installation_id,
          generation, native_sessions_last_seen, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      agentSessionId,
      agentRegistrationId,
      connectorInstallationId,
      generation,
      JSON.stringify({ [nativeSessionId]: Date.now() }),
      Date.now(),
    );
    // The generation number has already been derived from the latest row.
    // Older closed rows are transient gateway diagnostics, not audit history.
    this.db.run(
      `DELETE FROM lag_agent_sessions
       WHERE agent_registration_id = ? AND closed_at_ms IS NOT NULL`,
      agentRegistrationId,
    );
    const created = this.findOpen(agentRegistrationId);
    if (created === null || created.generation !== generation) {
      throw new AgentSessionStateCorrupt();
    }
    return created;
  }

  observeNativeSession(agentRegistrationId: string, nativeSessionId: string): AgentSessionRecord {
    const row = this.findOpenRow(agentRegistrationId);
    if (row === undefined) {
      throw new AgentSessionStateCorrupt();
    }
    const lastSeen = this.parseNativeSessions(row.native_sessions_last_seen);
    lastSeen[nativeSessionId] = Date.now();
    const bounded = Object.fromEntries(
      Object.entries(lastSeen)
        .sort(([leftId, leftSeen], [rightId, rightSeen]) =>
          rightSeen - leftSeen || leftId.localeCompare(rightId),
        )
        .slice(0, this.maxTrackedNativeSessions),
    );
    this.db.run(
      `UPDATE lag_agent_sessions
       SET native_sessions_last_seen = ?
       WHERE agent_session_id = ? AND closed_at_ms IS NULL`,
      JSON.stringify(bounded),
      row.agent_session_id,
    );
    const observed = this.findOpen(agentRegistrationId);
    if (observed === null) {
      throw new AgentSessionStateCorrupt();
    }
    return observed;
  }

  /** Returns true only when this exact native session was active in the current epoch. */
  endNativeSession(agentRegistrationId: string, nativeSessionId: string): boolean {
    const row = this.findOpenRow(agentRegistrationId);
    if (row === undefined) {
      return false;
    }
    const remaining = this.parseNativeSessions(row.native_sessions_last_seen);
    if (!(nativeSessionId in remaining)) {
      return false;
    }
    delete remaining[nativeSessionId];
    this.db.run(
      `UPDATE lag_agent_sessions
      SET native_sessions_last_seen = ?
       WHERE agent_session_id = ? AND closed_at_ms IS NULL`,
      JSON.stringify(remaining),
      row.agent_session_id,
    );
    return true;
  }

  private toRecord(row: AgentSessionRow): AgentSessionRecord {
    if (row.connector_installation_id === null) {
      throw new AgentSessionStateCorrupt();
    }
    const activeNativeSessionIds = Object.keys(
      this.parseNativeSessions(row.native_sessions_last_seen),
    ).sort();
    return {
      agentSessionId: row.agent_session_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      generation: row.generation,
      activeNativeSessionIds,
      closed: row.closed_at_ms !== null,
    };
  }

  private findOpenRow(agentRegistrationId: string): AgentSessionRow | undefined {
    return this.db.get<AgentSessionRow>(
      `SELECT agent_session_id, agent_registration_id, connector_installation_id,
              generation, native_sessions_last_seen, closed_at_ms
       FROM lag_agent_sessions
       WHERE agent_registration_id = ? AND closed_at_ms IS NULL`,
      agentRegistrationId,
    );
  }

  private parseNativeSessions(serialized: string): Record<string, number> {
    try {
      const parsed = JSON.parse(serialized) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new AgentSessionStateCorrupt();
      }
      const entries = Object.entries(parsed);
      if (
        entries.some(
          ([sessionId, lastSeen]) =>
            sessionId.length === 0 ||
            typeof lastSeen !== 'number' ||
            !Number.isSafeInteger(lastSeen) ||
            lastSeen < 0,
        )
      ) {
        throw new AgentSessionStateCorrupt();
      }
      return Object.fromEntries(entries) as Record<string, number>;
    } catch (error) {
      if (error instanceof AgentSessionStateCorrupt) {
        throw error;
      }
      throw new AgentSessionStateCorrupt();
    }
  }

  private pruneClosedHistory(agentRegistrationId?: string): void {
    const scope = agentRegistrationId === undefined
      ? ''
      : 'AND sessions.agent_registration_id = ?';
    this.db.run(
      `DELETE FROM lag_agent_sessions AS sessions
       WHERE sessions.closed_at_ms IS NOT NULL
         ${scope}
         AND sessions.generation < (
           SELECT MAX(latest.generation)
           FROM lag_agent_sessions AS latest
           WHERE latest.agent_registration_id = sessions.agent_registration_id
         )`,
      ...(agentRegistrationId === undefined ? [] : [agentRegistrationId]),
    );
  }
}
