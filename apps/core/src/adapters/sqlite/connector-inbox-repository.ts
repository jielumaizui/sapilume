import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';

export interface ConnectorInboxRecord {
  readonly inboxId: string;
  readonly identityKey: string;
  readonly agentRegistrationId: string;
  readonly agentSessionGeneration: number;
  readonly projectId: string;
  readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly stopCycle: number | null;
  readonly stopHookActive: boolean | null;
  readonly bridgeRequestId: string;
  readonly payloadSha256: string;
  readonly payload: string | null;
  readonly status: 'accepted' | 'committed' | 'discarded' | 'failed';
  readonly sourceRevisionId: string | null;
  readonly sourceGeneration: number | null;
  readonly permissionGeneration: number;
  readonly deletionGenerationObserved: number;
}

interface InboxRow {
  inbox_id: string;
  identity_key: string;
  agent_registration_id: string;
  agent_session_generation: number;
  project_id: string;
  event_kind: string;
  native_session_id: string;
  native_turn_id: string;
  stop_cycle: number | null;
  stop_hook_active: number | null;
  bridge_request_id: string;
  payload_sha256: string;
  payload: string | null;
  status: string;
  source_revision_id: string | null;
  source_generation: number | null;
  permission_generation: number;
  deletion_generation_observed: number;
}

const COLUMNS = `inbox_id, identity_key, agent_registration_id, agent_session_generation,
  project_id, event_kind, native_session_id, native_turn_id, stop_cycle, stop_hook_active,
  bridge_request_id, payload_sha256, payload, status, source_revision_id, source_generation,
  permission_generation, deletion_generation_observed`;

function toRecord(row: InboxRow): ConnectorInboxRecord {
  return {
    inboxId: row.inbox_id,
    identityKey: row.identity_key,
    agentRegistrationId: row.agent_registration_id,
    agentSessionGeneration: row.agent_session_generation,
    projectId: row.project_id,
    eventKind: row.event_kind as ConnectorInboxRecord['eventKind'],
    nativeSessionId: row.native_session_id,
    nativeTurnId: row.native_turn_id,
    stopCycle: row.stop_cycle,
    stopHookActive: row.stop_hook_active === null ? null : row.stop_hook_active === 1,
    bridgeRequestId: row.bridge_request_id,
    payloadSha256: row.payload_sha256,
    payload: row.payload,
    status: row.status as ConnectorInboxRecord['status'],
    sourceRevisionId: row.source_revision_id,
    sourceGeneration: row.source_generation,
    permissionGeneration: row.permission_generation,
    deletionGenerationObserved: row.deletion_generation_observed,
  };
}

/**
 * SQLite adapter for the ConnectorInbox (lag_connector_inbox). The inbox is
 * a short-lived durable acceptance buffer — never a second content library:
 * payloads are cleared on commit, discard and terminal failure.
 */
export class SqliteConnectorInboxRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insertAccepted(input: {
    identityKey: string;
    agentRegistrationId: string;
    agentSessionGeneration: number;
    projectId: string;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    nativeSessionId: string;
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    bridgeRequestId: string;
    payloadSha256: string;
    payload: string;
    permissionGeneration: number;
    deletionGenerationObserved: number;
  }): ConnectorInboxRecord {
    const inboxId = randomUUID();
    this.db.run(
      `INSERT INTO lag_connector_inbox
         (${COLUMNS}, received_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, NULL, ?, ?, ?)`,
      inboxId,
      input.identityKey,
      input.agentRegistrationId,
      input.agentSessionGeneration,
      input.projectId,
      input.eventKind,
      input.nativeSessionId,
      input.nativeTurnId,
      input.stopCycle,
      input.stopHookActive === null ? null : input.stopHookActive ? 1 : 0,
      input.bridgeRequestId,
      input.payloadSha256,
      input.payload,
      input.permissionGeneration,
      input.deletionGenerationObserved,
      Date.now(),
    );
    const created = this.get(inboxId);
    if (created === null) {
      throw new Error('CONNECTOR_INBOX_STATE_CORRUPT');
    }
    return created;
  }

  get(inboxId: string): ConnectorInboxRecord | null {
    const row = this.db.get<InboxRow>(
      `SELECT ${COLUMNS} FROM lag_connector_inbox WHERE inbox_id = ?`,
      inboxId,
    );
    return row === undefined ? null : toRecord(row);
  }

  findByIdentityKey(identityKey: string): ConnectorInboxRecord | null {
    const row = this.db.get<InboxRow>(
      `SELECT ${COLUMNS} FROM lag_connector_inbox WHERE identity_key = ?`,
      identityKey,
    );
    return row === undefined ? null : toRecord(row);
  }

  findStopByBridgeRequest(
    agentRegistrationId: string,
    nativeTurnId: string,
    bridgeRequestId: string,
  ): ConnectorInboxRecord | null {
    const row = this.db.get<InboxRow>(
      `SELECT ${COLUMNS} FROM lag_connector_inbox
       WHERE agent_registration_id = ? AND native_turn_id = ? AND bridge_request_id = ?
         AND event_kind = 'ASSISTANT_STOP_OBSERVED'`,
      agentRegistrationId,
      nativeTurnId,
      bridgeRequestId,
    );
    return row === undefined ? null : toRecord(row);
  }

  /** Highest stop cycle across every row of the turn, whatever its status. */
  maxStopCycleForTurn(agentRegistrationId: string, nativeTurnId: string): number {
    const row = this.db.get<{ maxCycle: number | null }>(
      `SELECT MAX(stop_cycle) AS maxCycle FROM lag_connector_inbox
       WHERE agent_registration_id = ? AND native_turn_id = ?
         AND event_kind = 'ASSISTANT_STOP_OBSERVED'`,
      agentRegistrationId,
      nativeTurnId,
    );
    return row?.maxCycle ?? 0;
  }

  pendingVolume(): { rows: number; payloadBytes: number } {
    const row = this.db.get<{ rows: number; bytes: number | null }>(
      `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes
       FROM lag_connector_inbox WHERE status = 'accepted'`,
    );
    return { rows: row?.rows ?? 0, payloadBytes: row?.bytes ?? 0 };
  }

  markCommitted(inboxId: string, sourceRevisionId: string, sourceGeneration: number): void {
    this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'committed', source_revision_id = ?, source_generation = ?,
           payload = NULL, processed_at_ms = ?
       WHERE inbox_id = ? AND status = 'accepted'`,
      sourceRevisionId,
      sourceGeneration,
      Date.now(),
      inboxId,
    );
  }

  markDiscarded(inboxId: string): void {
    this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = ?
       WHERE inbox_id = ? AND status = 'accepted'`,
      Date.now(),
      inboxId,
    );
  }

  markFailedTerminal(inboxId: string): void {
    this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'failed', payload = NULL, processed_at_ms = ?
       WHERE inbox_id = ? AND status = 'accepted'`,
      Date.now(),
      inboxId,
    );
  }

  /** LifecycleParticipant: discard or clean every row of a deleted target. */
  applyTombstone(
    agentRegistrationId: string,
    nativeSessionId: string,
    tombstoneGeneration: number,
  ): void {
    this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = ?
       WHERE agent_registration_id = ? AND native_session_id = ?
         AND status = 'accepted' AND deletion_generation_observed < ?`,
      Date.now(),
      agentRegistrationId,
      nativeSessionId,
      tombstoneGeneration,
    );
    this.db.run(
      `UPDATE lag_connector_inbox
       SET payload = NULL, source_revision_id = NULL
       WHERE agent_registration_id = ? AND native_session_id = ?
         AND status = 'committed'`,
      agentRegistrationId,
      nativeSessionId,
    );
  }
}
