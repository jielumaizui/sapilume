import type { SqliteDatabase } from './database.js';
import {
  ConnectorTurnRecordSchema,
  type ConnectorTurnIdentity,
  type ConnectorTurnRecord,
  type ConversationIdentity,
} from '../../modules/connector-turn/connector-turn-contract.js';
import {
  ConnectorTurnStateCorrupt,
  type ConnectorTurnRepository,
} from '../../modules/connector-turn/connector-turn.js';

interface ConnectorTurnRow {
  turn_id: string;
  agent_registration_id: string;
  connector_installation_id: string;
  native_session_id: string;
  native_turn_id: string;
  agent_session_generation: number;
  project_id: string;
  project_resolution: string;
  capture_permission_generation: number | null;
  context_permission_generation: number | null;
  deletion_generation_observed: number;
  last_stop_cycle: number;
  state: string;
}

const COLUMNS = `turn_id, agent_registration_id, connector_installation_id,
  native_session_id, native_turn_id, agent_session_generation, project_id,
  project_resolution, capture_permission_generation, context_permission_generation,
  deletion_generation_observed, last_stop_cycle, state`;

function toRecord(row: ConnectorTurnRow): ConnectorTurnRecord {
  const parsed = ConnectorTurnRecordSchema.safeParse({
    turnId: row.turn_id,
    agentRegistrationId: row.agent_registration_id,
    connectorInstallationId: row.connector_installation_id,
    nativeSessionId: row.native_session_id,
    nativeTurnId: row.native_turn_id,
    agentSessionGeneration: row.agent_session_generation,
    projectId: row.project_id,
    projectResolution: row.project_resolution,
    capturePermissionGeneration: row.capture_permission_generation,
    contextPermissionGeneration: row.context_permission_generation,
    deletionGenerationObserved: row.deletion_generation_observed,
    lastStopCycle: row.last_stop_cycle,
    state: row.state,
  });
  if (!parsed.success) {
    throw new ConnectorTurnStateCorrupt();
  }
  return parsed.data;
}

export class SqliteConnectorTurnRepository implements ConnectorTurnRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  find(identity: ConnectorTurnIdentity): ConnectorTurnRecord | null {
    const row = this.db.get<ConnectorTurnRow>(
      `SELECT ${COLUMNS} FROM lag_connector_turns
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ?`,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
    );
    return row === undefined ? null : toRecord(row);
  }

  findLatestOpenForNativeSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): ConnectorTurnRecord | null {
    const row = this.db.get<ConnectorTurnRow>(
      `SELECT ${COLUMNS} FROM lag_connector_turns
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND state = 'OPEN'
       ORDER BY opened_at_ms DESC LIMIT 1`,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
    );
    return row === undefined ? null : toRecord(row);
  }

  findOpenIds(turnIds: readonly string[]): readonly string[] {
    const open: string[] = [];
    for (let offset = 0; offset < turnIds.length; offset += 500) {
      const chunk = turnIds.slice(offset, offset + 500);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      open.push(...this.db
        .all<{ turn_id: string }>(
          `SELECT turn_id FROM lag_connector_turns
           WHERE state = 'OPEN' AND turn_id IN (${placeholders})`,
          ...chunk,
        )
        .map((row) => row.turn_id));
    }
    return open;
  }

  insert(input: ConnectorTurnRecord): ConnectorTurnRecord {
    this.db.run(
      `INSERT INTO lag_connector_turns (
         turn_id, agent_registration_id, connector_installation_id,
         native_session_id, native_turn_id, agent_session_generation,
         project_id, project_resolution, capture_permission_generation,
         context_permission_generation, deletion_generation_observed,
         last_stop_cycle, state,
         opened_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
      input.turnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.agentSessionGeneration,
      input.projectId,
      input.projectResolution,
      input.capturePermissionGeneration,
      input.contextPermissionGeneration,
      input.deletionGenerationObserved,
      input.lastStopCycle,
      Date.now(),
    );
    const created = this.find(input);
    if (created === null) {
      throw new ConnectorTurnStateCorrupt();
    }
    return created;
  }

  reserveNextStopCycle(turnId: string): number {
    const updated = this.db.run(
      `UPDATE lag_connector_turns
       SET last_stop_cycle = last_stop_cycle + 1
       WHERE turn_id = ? AND state = 'OPEN'`,
      turnId,
    );
    if (updated.changes !== 1) {
      throw new ConnectorTurnStateCorrupt();
    }
    const cycle = this.db.get<{ last_stop_cycle: number }>(
      'SELECT last_stop_cycle FROM lag_connector_turns WHERE turn_id = ?',
      turnId,
    )?.last_stop_cycle;
    if (!Number.isSafeInteger(cycle) || (cycle ?? 0) < 1) {
      throw new ConnectorTurnStateCorrupt();
    }
    return cycle as number;
  }

  attachPermissionGenerations(
    turnId: string,
    capturePermissionGeneration: number | null,
    contextPermissionGeneration: number | null,
  ): ConnectorTurnRecord {
    this.db.run(
      `UPDATE lag_connector_turns SET
         capture_permission_generation = COALESCE(capture_permission_generation, ?),
         context_permission_generation = COALESCE(context_permission_generation, ?)
       WHERE turn_id = ? AND state = 'OPEN'`,
      capturePermissionGeneration,
      contextPermissionGeneration,
      turnId,
    );
    const row = this.db.get<ConnectorTurnRow>(
      `SELECT ${COLUMNS} FROM lag_connector_turns WHERE turn_id = ?`,
      turnId,
    );
    if (row === undefined) {
      throw new ConnectorTurnStateCorrupt();
    }
    return toRecord(row);
  }

  closeOtherOpen(identity: ConnectorTurnIdentity): void {
    this.db.run(
      `UPDATE lag_connector_turns
       SET state = 'ENDED', ended_at_ms = ?
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id != ? AND state = 'OPEN'`,
      Date.now(),
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
    );
  }

  closeAllOpen(): void {
    this.db.run(
      "UPDATE lag_connector_turns SET state = 'ENDED', ended_at_ms = ? WHERE state = 'OPEN'",
      Date.now(),
    );
  }

  closeOpenForRegistration(agentRegistrationId: string): void {
    this.db.run(
      `UPDATE lag_connector_turns SET state = 'ENDED', ended_at_ms = ?
       WHERE agent_registration_id = ? AND state = 'OPEN'`,
      Date.now(),
      agentRegistrationId,
    );
  }

  closeOpenForNativeSession(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): void {
    this.db.run(
      `UPDATE lag_connector_turns SET state = 'ENDED', ended_at_ms = ?
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND state = 'OPEN'`,
      Date.now(),
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
    );
  }

  markDeleted(input: ConversationIdentity & { deletionGeneration: number }): void {
    this.db.run(
      `UPDATE lag_connector_turns
       SET state = 'DELETED', deleted_at_ms = ?
       WHERE turn_id = ? AND agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ? AND project_id = ?
         AND deletion_generation_observed < ?`,
      Date.now(),
      input.turnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.projectId,
      input.deletionGeneration,
    );
  }
}
