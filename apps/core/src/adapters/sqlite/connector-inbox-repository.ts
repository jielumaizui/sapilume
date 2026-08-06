import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import type {
  LegacySourceDeletion,
  SourceDeletion,
} from '../../modules/data-lifecycle/data-lifecycle.js';

export interface ConnectorInboxRecord {
  readonly acceptanceSeq: number;
  readonly inboxId: string;
  readonly identityKey: string;
  readonly turnId: string | null;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly projectId: string;
  readonly projectResolution: 'EXACT' | 'AUTHORIZED_DEFAULT' | 'LEGACY_UNSCOPED';
  readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly stopCycle: number | null;
  readonly stopHookActive: boolean | null;
  readonly bridgeRequestId: string;
  readonly payloadSha256: string;
  readonly payload: string | null;
  readonly status: 'accepted' | 'running' | 'committed' | 'discarded' | 'retry_wait' | 'failed';
  readonly sourceRevisionId: string | null;
  readonly sourceGeneration: number | null;
  readonly permissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number;
  readonly receivedAtMs: number;
  readonly retryCount: number;
  readonly nextRetryAtMs: number | null;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimedAtMs: number | null;
  readonly leaseUntilMs: number | null;
}

/** One claimed inbox row: the durable lease plus its pre-claim snapshot. */
export interface ConnectorInboxClaim {
  readonly record: ConnectorInboxRecord;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
}

export interface ConnectorInboxFailureSummary {
  readonly count: number;
  readonly latestInboxId: string;
  readonly latestEventKind: ConnectorInboxRecord['eventKind'];
  readonly latestErrorCode: string;
  readonly latestAttempts: number;
}

export class ConnectorInboxStateCorrupt extends Error {
  readonly code = 'CONNECTOR_INBOX_STATE_CORRUPT';

  constructor() {
    super('The authoritative ConnectorInbox state is missing or invalid');
    this.name = 'ConnectorInboxStateCorrupt';
  }
}

interface InboxRow {
  acceptance_seq: number;
  inbox_id: string;
  identity_key: string;
  turn_id: string | null;
  agent_registration_id: string;
  connector_installation_id: string;
  agent_session_generation: number;
  project_id: string;
  project_resolution: string;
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
  occurred_at_ms: number | null;
  captured_at_ms: number;
  received_at_ms: number;
  retry_count: number;
  next_retry_at_ms: number | null;
  last_error_code: string | null;
  claim_token: string | null;
  claimed_at_ms: number | null;
  lease_until_ms: number | null;
}

const COLUMNS = `acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id, project_resolution,
  event_kind, native_session_id, native_turn_id, stop_cycle, stop_hook_active,
  bridge_request_id, payload_sha256, payload, status, source_revision_id, source_generation,
  permission_generation, deletion_generation_observed, occurred_at_ms, captured_at_ms,
  received_at_ms, retry_count, next_retry_at_ms, last_error_code,
  claim_token, claimed_at_ms, lease_until_ms`;

function toRecord(row: InboxRow): ConnectorInboxRecord {
  return {
    acceptanceSeq: row.acceptance_seq,
    inboxId: row.inbox_id,
    identityKey: row.identity_key,
    turnId: row.turn_id,
    agentRegistrationId: row.agent_registration_id,
    connectorInstallationId: row.connector_installation_id,
    agentSessionGeneration: row.agent_session_generation,
    projectId: row.project_id,
    projectResolution: row.project_resolution as ConnectorInboxRecord['projectResolution'],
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
    occurredAtMs: row.occurred_at_ms,
    capturedAtMs: row.captured_at_ms,
    receivedAtMs: row.received_at_ms,
    retryCount: row.retry_count,
    nextRetryAtMs: row.next_retry_at_ms,
    lastErrorCode: row.last_error_code,
    claimToken: row.claim_token,
    claimedAtMs: row.claimed_at_ms,
    leaseUntilMs: row.lease_until_ms,
  };
}

/**
 * SQLite adapter for the ConnectorInbox (lag_connector_inbox). The inbox is
 * a short-lived durable acceptance buffer — never a second content library:
 * payloads are cleared on commit, discard and terminal failure. It is also
 * the CAPTURE lane's only durable work state: accepted -> running ->
 * committed|discarded|retry_wait|failed transitions are atomic CAS bound to
 * a persisted claim token. There is no second job table.
 */
export class SqliteConnectorInboxRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insertAccepted(input: {
    identityKey: string;
    turnId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    agentSessionGeneration: number;
    projectId: string;
    projectResolution: 'EXACT' | 'AUTHORIZED_DEFAULT';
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
    occurredAtMs: number | null;
    capturedAtMs: number;
  }): ConnectorInboxRecord {
    const inboxId = randomUUID();
    const receivedAtMs = Date.now();
    this.db.run(
      `INSERT INTO lag_connector_inbox
         (inbox_id, identity_key, turn_id, agent_registration_id,
          connector_installation_id, agent_session_generation, project_id,
          project_resolution, event_kind, native_session_id, native_turn_id,
          stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
          payload, status, source_revision_id, source_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, next_retry_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               'accepted', NULL, NULL, ?, ?, ?, ?, ?, ?)`,
      inboxId,
      input.identityKey,
      input.turnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.agentSessionGeneration,
      input.projectId,
      input.projectResolution,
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
      input.occurredAtMs,
      input.capturedAtMs,
      receivedAtMs,
      receivedAtMs,
    );
    const created = this.get(inboxId);
    if (created === null) {
      throw new ConnectorInboxStateCorrupt();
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
    connectorInstallationId: string,
    nativeSessionId: string,
    nativeTurnId: string,
    bridgeRequestId: string,
  ): ConnectorInboxRecord | null {
    const row = this.db.get<InboxRow>(
      `SELECT ${COLUMNS} FROM lag_connector_inbox
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ? AND bridge_request_id = ?
         AND event_kind = 'ASSISTANT_STOP_OBSERVED'`,
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
      nativeTurnId,
      bridgeRequestId,
    );
    return row === undefined ? null : toRecord(row);
  }

  pendingVolume(): { rows: number; payloadBytes: number } {
    const row = this.db.get<{ rows: number; bytes: number | null }>(
      `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes
       FROM lag_connector_inbox WHERE status IN ('accepted', 'running', 'retry_wait')`,
    );
    return { rows: row?.rows ?? 0, payloadBytes: row?.bytes ?? 0 };
  }

  /**
   * Claims due rows with one CAS per row. One due head per canonical turn
   * keeps acceptance order: an earlier accepted, retrying or running row of
   * the same turn blocks every later one. Only unclaimed rows are handed
   * out; expired leases are recycled solely by restart recovery.
   */
  claimDue(nowMs: number, limit: number, leaseMs: number): ConnectorInboxClaim[] {
    const due = this.db.all<{ inbox_id: string }>(
      `SELECT candidate.inbox_id
       FROM lag_connector_inbox AS candidate
       WHERE candidate.status IN ('accepted', 'retry_wait')
         AND COALESCE(candidate.next_retry_at_ms, candidate.received_at_ms) <= ?
         AND candidate.claim_token IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM lag_connector_inbox AS earlier
           WHERE earlier.turn_id = candidate.turn_id
             AND earlier.status IN ('accepted', 'running', 'retry_wait')
             AND earlier.acceptance_seq < candidate.acceptance_seq
         )
       ORDER BY candidate.acceptance_seq
       LIMIT ?`,
      nowMs,
      limit,
    );
    const claims: ConnectorInboxClaim[] = [];
    for (const { inbox_id: inboxId } of due) {
      const claimToken = randomUUID();
      const claimedAtMs = Date.now();
      const leaseUntilMs = claimedAtMs + leaseMs;
      const claimed = this.db.run(
        `UPDATE lag_connector_inbox
         SET status = 'running', claim_token = ?, claimed_at_ms = ?,
             lease_until_ms = ?, next_retry_at_ms = NULL
         WHERE inbox_id = ? AND status IN ('accepted', 'retry_wait')
           AND claim_token IS NULL`,
        claimToken,
        claimedAtMs,
        leaseUntilMs,
        inboxId,
      );
      if (claimed.changes !== 1) {
        continue;
      }
      const record = this.get(inboxId);
      if (record === null || record.status !== 'running') {
        throw new ConnectorInboxStateCorrupt();
      }
      claims.push({ record, claimToken, claimedAtMs, leaseUntilMs });
    }
    return claims;
  }

  /** Claims one specific row for the public drain seam; null when not claimable. */
  claimSpecific(inboxId: string, leaseMs: number): ConnectorInboxClaim | null {
    const row = this.get(inboxId);
    if (row === null || (row.status !== 'accepted' && row.status !== 'retry_wait')) {
      return null;
    }
    if (row.turnId !== null && this.hasEarlierPending(row.turnId, row.acceptanceSeq)) {
      return null;
    }
    const claimToken = randomUUID();
    const claimedAtMs = Date.now();
    const leaseUntilMs = claimedAtMs + leaseMs;
    const claimed = this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'running', claim_token = ?, claimed_at_ms = ?,
           lease_until_ms = ?, next_retry_at_ms = NULL
       WHERE inbox_id = ? AND status IN ('accepted', 'retry_wait')
         AND claim_token IS NULL`,
      claimToken,
      claimedAtMs,
      leaseUntilMs,
      inboxId,
    );
    if (claimed.changes !== 1) {
      return null;
    }
    const record = this.get(inboxId);
    if (record === null || record.status !== 'running') {
      throw new ConnectorInboxStateCorrupt();
    }
    return { record, claimToken, claimedAtMs, leaseUntilMs };
  }

  /** Extends a live claim's lease. False for foreign or expired tokens. */
  renewClaim(inboxId: string, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE lag_connector_inbox
         SET lease_until_ms = ?
         WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`,
        leaseUntilMs,
        inboxId,
        claimToken,
      ).changes === 1
    );
  }

  /** Commits one claimed row: the receipt completes under the same token. */
  completeClaimCommitted(
    inboxId: string,
    claimToken: string,
    sourceRevisionId: string | null,
    sourceGeneration: number | null,
  ): void {
    const result = this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'committed', source_revision_id = ?, source_generation = ?,
           payload = NULL, processed_at_ms = ?, next_retry_at_ms = NULL,
           last_error_code = NULL,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`,
      sourceRevisionId,
      sourceGeneration,
      Date.now(),
      inboxId,
      claimToken,
    );
    if (result.changes !== 1) {
      throw new ConnectorInboxStateCorrupt();
    }
  }

  completeClaimDiscarded(inboxId: string, claimToken: string, errorCode: string): void {
    const result = this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = ?,
           next_retry_at_ms = NULL, last_error_code = ?,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`,
      Date.now(),
      errorCode,
      inboxId,
      claimToken,
    );
    if (result.changes !== 1) {
      throw new ConnectorInboxStateCorrupt();
    }
  }

  /** Bounded retry: the row waits for its next attempt with the error recorded. */
  failClaimRetry(inboxId: string, claimToken: string, nextRetryAtMs: number, errorCode: string): void {
    const result = this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'retry_wait', retry_count = retry_count + 1,
           next_retry_at_ms = ?, last_error_code = ?,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`,
      nextRetryAtMs,
      errorCode,
      inboxId,
      claimToken,
    );
    if (result.changes !== 1) {
      throw new ConnectorInboxStateCorrupt();
    }
  }

  /**
   * Releases a claim back to its pre-claim status without recording an
   * attempt. The public drain seam uses it when the drain itself throws:
   * the caller receives the error and the row becomes claimable again.
   */
  releaseClaim(inboxId: string, claimToken: string, restoreStatus: 'accepted' | 'retry_wait'): void {
    const result = this.db.run(
      `UPDATE lag_connector_inbox
       SET status = ?, next_retry_at_ms = ?,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`,
      restoreStatus,
      Date.now(),
      inboxId,
      claimToken,
    );
    if (result.changes !== 1) {
      throw new ConnectorInboxStateCorrupt();
    }
  }

  failClaimTerminal(inboxId: string, claimToken: string, errorCode: string): void {
    const result = this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'failed', payload = NULL, processed_at_ms = ?,
           retry_count = retry_count + 1, next_retry_at_ms = NULL,
           last_error_code = ?,
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`,
      Date.now(),
      errorCode,
      inboxId,
      claimToken,
    );
    if (result.changes !== 1) {
      throw new ConnectorInboxStateCorrupt();
    }
  }

  /**
   * Restart-only recovery: leases that expired while no runner was alive go
   * back to retry_wait without consuming an attempt (attempt counts record
   * executed failures, not process death). Every other row is untouched.
   */
  recoverExpiredClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'retry_wait', next_retry_at_ms = ?,
           last_error_code = 'CONNECTOR_INBOX_LEASE_EXPIRED',
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE status = 'running' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }

  /** Terminal-discard every unfinished row of an unverified restore lineage. */
  discardUnverifiedAccepted(nowMs: number): number {
    return this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = ?,
           next_retry_at_ms = NULL, last_error_code = 'RESTORE_LINEAGE_UNCONFIRMED',
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE status IN ('accepted', 'running', 'retry_wait')`,
      nowMs,
    ).changes;
  }

  /** One earlier pending row blocks a later one of the same canonical turn. */
  hasEarlierPending(turnId: string, acceptanceSeq: number): boolean {
    return (
      this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM lag_connector_inbox
         WHERE turn_id = ? AND status IN ('accepted', 'running', 'retry_wait')
           AND acceptance_seq < ?
         LIMIT 1`,
        turnId,
        acceptanceSeq,
      ) !== undefined
    );
  }

  terminalFailureSummary(): ConnectorInboxFailureSummary | null {
    const count =
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM lag_connector_inbox WHERE status = 'failed'",
      )?.n ?? 0;
    if (count === 0) {
      return null;
    }
    const latest = this.db.get<{
      inbox_id: string;
      event_kind: ConnectorInboxRecord['eventKind'];
      last_error_code: string | null;
      retry_count: number;
    }>(
      `SELECT inbox_id, event_kind, last_error_code, retry_count
       FROM lag_connector_inbox WHERE status = 'failed'
       ORDER BY processed_at_ms DESC, acceptance_seq DESC LIMIT 1`,
    );
    if (latest === undefined || latest.last_error_code === null) {
      throw new ConnectorInboxStateCorrupt();
    }
    return {
      count,
      latestInboxId: latest.inbox_id,
      latestEventKind: latest.event_kind,
      latestErrorCode: latest.last_error_code,
      latestAttempts: latest.retry_count,
    };
  }

  /** Terminal receipts outlive every bridge-internal retry but not forever. */
  purgeTerminalReceipts(processedBeforeMs: number, limit: number): number {
    if (
      !Number.isSafeInteger(processedBeforeMs) ||
      processedBeforeMs < 0 ||
      !Number.isInteger(limit) ||
      limit < 1
    ) {
      throw new ConnectorInboxStateCorrupt();
    }
    return this.db.run(
      `DELETE FROM lag_connector_inbox
       WHERE inbox_id IN (
         SELECT inbox_id FROM lag_connector_inbox
         WHERE status IN ('committed', 'discarded', 'failed')
           AND processed_at_ms <= ?
         ORDER BY processed_at_ms, acceptance_seq
         LIMIT ?
       )`,
      processedBeforeMs,
      limit,
    ).changes;
  }

  /** LifecycleParticipant: discard or clean every row of a deleted target. */
  applyTombstone(input: SourceDeletion): void {
    this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = ?,
           next_retry_at_ms = NULL, last_error_code = 'DELETED_GENERATION',
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE turn_id = ? AND agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ? AND project_id = ?
         AND status IN ('accepted', 'running', 'retry_wait')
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
    this.db.run(
      `UPDATE lag_connector_inbox
       SET payload = NULL, source_revision_id = NULL
       WHERE turn_id = ? AND agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ? AND project_id = ?
         AND status = 'committed' AND source_generation <= ?`,
      input.turnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.projectId,
      input.sourceGeneration,
    );
  }

  /** Restore-only projection for rows migrated from the pre-ConnectorTurn schema. */
  applyLegacyTombstone(input: LegacySourceDeletion): void {
    this.db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = ?,
           next_retry_at_ms = NULL, last_error_code = 'DELETED_GENERATION',
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE turn_id IS NULL AND connector_installation_id = 'legacy-unscoped'
         AND agent_registration_id = ? AND native_session_id = ?
         AND status IN ('accepted', 'running', 'retry_wait')
         AND deletion_generation_observed < ?`,
      Date.now(),
      input.agentRegistrationId,
      input.nativeSessionId,
      input.deletionGeneration,
    );
    this.db.run(
      `UPDATE lag_connector_inbox
       SET payload = NULL, source_revision_id = NULL
       WHERE turn_id IS NULL AND connector_installation_id = 'legacy-unscoped'
         AND agent_registration_id = ? AND native_session_id = ?
         AND status = 'committed' AND source_generation <= ?`,
      input.agentRegistrationId,
      input.nativeSessionId,
      input.sourceGeneration,
    );
  }
}
