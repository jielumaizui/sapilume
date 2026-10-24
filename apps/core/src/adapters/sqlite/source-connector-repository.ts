import { randomUUID } from 'node:crypto';
import type {
  ConnectorEventIdentity,
  SourceConnectorAcceptanceInput,
  SourceConnectorFailureSummary,
  SourceConnectorInboxClaim,
  SourceConnectorInboxRecord,
  SourceConnectorTurnRecord,
} from '../../modules/source-evidence/source-evidence-contract.js';
import type { ConnectorTurnSourceFacts } from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { type ConnectorInboxRow, type ConnectorTurnRow, connectorInboxFromRow, connectorTurnFromRow } from './source-evidence-row-codec.js';
import {
  COMPLETE_CONNECTOR_INBOX_SQL,
  CONNECTOR_HAS_EARLIER_SUFFIX,
  CONNECTOR_INBOX_SELECT,
  CONNECTOR_PENDING_VOLUME_SQL,
  CONNECTOR_TURN_FACTS_SELECT,
  DUE_CONNECTOR_INBOX_SQL,
  FINISH_CONNECTOR_INBOX_SQL,
  LATEST_FAILED_CONNECTOR_SQL,
  RECOVER_EXPIRED_CONNECTOR_INBOX_SQL,
  RELEASE_CONNECTOR_INBOX_SQL,
  RENEW_CONNECTOR_INBOX_SQL,
  RETRY_CONNECTOR_INBOX_SQL,
} from './source-evidence-sql.js';
import { SqliteSourceHistoryRepository } from './source-history-repository.js';

/** SQLite SourceEvidence leaf for ConnectorTurn and durable inbox state. */
export abstract class SqliteSourceConnectorRepository extends SqliteSourceHistoryRepository {
  findConnectorTurn(connectorTurnId: string): ConnectorTurnSourceFacts | null {
    return this.db.get<ConnectorTurnSourceFacts>(`${CONNECTOR_TURN_FACTS_SELECT} WHERE connector_turn_id = ?`, connectorTurnId) ?? null;
  }

  findConnectorTurnForRevision(sourceRevisionId: string): ConnectorTurnSourceFacts | null {
    return this.db.get<ConnectorTurnSourceFacts>(`${CONNECTOR_TURN_FACTS_SELECT} WHERE source_revision_id = ?`, sourceRevisionId) ?? null;
  }

  findConnectorTurnByIdentity(identity: ConnectorEventIdentity): SourceConnectorTurnRecord | null {
    return connectorTurnFromRow(
      this.db.get<ConnectorTurnRow>(
        `SELECT turn.connector_turn_id, inbox.inbox_id,
              turn.agent_registration_id, turn.connector_installation_id,
              turn.native_session_id, turn.native_turn_id, turn.event_kind,
              turn.agent_session_generation_observed, turn.permission_generation_observed,
              turn.deletion_generation_observed, turn.stop_cycle, turn.stop_hook_active,
              turn.origin, turn.history_range_id, turn.history_range_fidelity, turn.live_observed_at_ms,
              turn.native_cursor, turn.continuity_gap_code, turn.continuity_gap_after_cursor,
              turn.payload_sha256, turn.cwd_hint, turn.occurred_at_ms,
              turn.captured_at_ms, turn.source_revision_id
       FROM se_connector_turns AS turn
       LEFT JOIN se_connector_inbox AS inbox USING (connector_turn_id)
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.native_turn_id = ? AND turn.event_kind = ?`,
        identity.agentRegistrationId,
        identity.connectorInstallationId,
        identity.nativeSessionId,
        identity.nativeTurnId,
        identity.eventKind,
      ),
    );
  }

  findConnectorInboxByIdentity(identity: ConnectorEventIdentity): SourceConnectorInboxRecord | null {
    return connectorInboxFromRow(
      this.db.get<ConnectorInboxRow>(
        `${CONNECTOR_INBOX_SELECT}
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.native_turn_id = ? AND turn.event_kind = ?`,
        identity.agentRegistrationId,
        identity.connectorInstallationId,
        identity.nativeSessionId,
        identity.nativeTurnId,
        identity.eventKind,
      ),
    );
  }

  insertConnectorAcceptance(input: SourceConnectorAcceptanceInput): SourceConnectorInboxRecord {
    const historyRange =
      input.historyRangeId == null
        ? null
        : this.db.get<{ fidelity: SourceConnectorTurnRecord['historyRangeFidelity'] }>(
            `SELECT range.fidelity FROM se_conversation_history_ranges AS range
       JOIN se_conversation_history_streams AS stream USING (history_stream_id)
       WHERE range.history_range_id = ? AND stream.agent_registration_id = ?
         AND stream.connector_installation_id = ? AND stream.native_session_id = ?
         AND range.import_operation_id IS NOT NULL AND range.fidelity != 'UNAVAILABLE'`,
            input.historyRangeId,
            input.agentRegistrationId,
            input.connectorInstallationId,
            input.nativeSessionId,
          );
    if (input.historyRangeId != null && (input.origin !== 'HISTORY_BACKFILL' || historyRange == null)) throw new SourceEvidenceStateCorrupt();
    const connectorTurnId = randomUUID();
    const inboxId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO se_connector_turns
         (connector_turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, event_kind,
          agent_session_generation_observed, permission_generation_observed,
          deletion_generation_observed, stop_cycle, origin, native_cursor,
          continuity_gap_code, continuity_gap_after_cursor, payload_sha256, cwd_hint,
          stop_hook_active, occurred_at_ms, captured_at_ms, accepted_at_ms, history_range_id, history_range_fidelity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      connectorTurnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.eventKind,
      input.agentSessionGeneration,
      input.permissionGeneration,
      input.deletionGenerationObserved,
      input.stopCycle,
      input.origin,
      input.nativeCursor ?? null,
      input.continuityGap?.code ?? null,
      input.continuityGap?.afterCursor ?? null,
      input.payloadSha256.replace(/^sha256:/, ''),
      input.cwdHint,
      input.stopHookActive === null ? null : input.stopHookActive ? 1 : 0,
      input.occurredAtMs,
      input.capturedAtMs,
      now,
      input.historyRangeId ?? null,
      historyRange?.fidelity ?? null,
    );
    this.db.run(
      `INSERT INTO se_connector_inbox
         (inbox_id, connector_turn_id, bridge_request_id, payload_sha256, payload,
          status, due_at_ms, received_at_ms)
       VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?)`,
      inboxId,
      connectorTurnId,
      input.bridgeRequestId,
      input.payloadSha256.replace(/^sha256:/, ''),
      Buffer.from(input.payload, 'utf8'),
      now,
      now,
    );
    const created = this.getConnectorInbox(inboxId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }

  isOriginalHistoryTurn(turn: SourceConnectorTurnRecord): boolean {
    if (turn.historyRangeId === null || turn.historyRangeFidelity !== 'ORIGINAL_COMPLETE') return false;
    return (
      this.db.get(
        `SELECT 1 FROM se_conversation_history_ranges AS range JOIN se_conversation_history_streams AS stream USING (history_stream_id)
       WHERE range.history_range_id = ? AND range.fidelity = 'ORIGINAL_COMPLETE' AND range.import_state = 'IMPORTED'
         AND range.imported_event_count = range.planned_event_count AND stream.agent_registration_id = ?
         AND stream.connector_installation_id = ? AND stream.native_session_id = ?`,
        turn.historyRangeId,
        turn.agentRegistrationId,
        turn.connectorInstallationId,
        turn.nativeSessionId,
      ) !== undefined
    );
  }

  noteConnectorLiveObservation(connectorTurnId: string, capturedAtMs: number): void {
    this.db.run(
      `UPDATE se_connector_turns SET live_observed_at_ms = ?
       WHERE connector_turn_id = ? AND origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NULL`,
      capturedAtMs,
      connectorTurnId,
    );
  }

  getConnectorInbox(inboxId: string): SourceConnectorInboxRecord | null {
    return connectorInboxFromRow(this.db.get<ConnectorInboxRow>(`${CONNECTOR_INBOX_SELECT} WHERE inbox.inbox_id = ?`, inboxId));
  }

  connectorInboxPendingVolume(): { rows: number; payloadBytes: number } {
    const row = this.db.get<{ rows: number; bytes: number }>(CONNECTOR_PENDING_VOLUME_SQL);
    return { rows: row?.rows ?? 0, payloadBytes: row?.bytes ?? 0 };
  }

  hasEarlierConnectorInboxEvent(inboxId: string): boolean {
    return this.db.get(`${CONNECTOR_INBOX_SELECT}${CONNECTOR_HAS_EARLIER_SUFFIX}`, inboxId) !== undefined;
  }

  claimDueConnectorInbox(nowMs: number, limit: number, leaseMs: number): SourceConnectorInboxClaim[] {
    return this.db.transaction(() =>
      this.claimConnectorInboxIds(
        this.db.all<{ inbox_id: string }>(DUE_CONNECTOR_INBOX_SQL, nowMs, nowMs, limit).map((row) => row.inbox_id),
        leaseMs,
      ),
    );
  }

  claimConnectorInbox(inboxId: string, leaseMs: number): SourceConnectorInboxClaim | null {
    return this.db.transaction(() => this.claimConnectorInboxIds([inboxId], leaseMs)[0] ?? null);
  }

  private claimConnectorInboxIds(inboxIds: readonly string[], leaseMs: number): SourceConnectorInboxClaim[] {
    const assignments = [...new Set(inboxIds)].map((inboxId) => ({ inboxId, claimToken: randomUUID() }));
    if (assignments.length === 0) return [];
    const payload = JSON.stringify(assignments);
    const claimedAtMs = Date.now();
    const leaseUntilMs = claimedAtMs + leaseMs;
    const claimed = this.db.all<{ inbox_id: string; claim_token: string }>(
      `UPDATE se_connector_inbox
       SET status = 'running',
           claim_token = (
             SELECT json_extract(value, '$.claimToken') FROM json_each(?)
             WHERE json_extract(value, '$.inboxId') = se_connector_inbox.inbox_id
           ),
           claimed_at_ms = ?, lease_until_ms = ?
       WHERE inbox_id IN (
         SELECT json_extract(value, '$.inboxId') FROM json_each(?)
       )
         AND status IN ('accepted', 'retry_wait') AND claim_token IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM se_connector_inbox AS earlier_inbox
           JOIN se_connector_turns AS earlier_turn USING (connector_turn_id)
           JOIN se_connector_turns AS candidate_turn
             ON candidate_turn.connector_turn_id = se_connector_inbox.connector_turn_id
           WHERE earlier_turn.agent_registration_id = candidate_turn.agent_registration_id
             AND earlier_turn.connector_installation_id = candidate_turn.connector_installation_id
             AND earlier_turn.native_session_id = candidate_turn.native_session_id
             AND earlier_turn.acceptance_seq < candidate_turn.acceptance_seq
             AND earlier_inbox.status IN ('accepted', 'running', 'retry_wait')
         )
       RETURNING inbox_id, claim_token`,
      payload,
      claimedAtMs,
      leaseUntilMs,
      payload,
    );
    if (claimed.length === 0) return [];
    const records = new Map<string, SourceConnectorInboxRecord>();
    for (const row of this.db.all<ConnectorInboxRow>(
      `${CONNECTOR_INBOX_SELECT}
       WHERE inbox.inbox_id IN (
         SELECT json_extract(value, '$.inboxId') FROM json_each(?)
       )`,
      payload,
    )) {
      const record = connectorInboxFromRow(row);
      if (record === null) throw new SourceEvidenceStateCorrupt();
      records.set(row.inbox_id, record);
    }
    const claimedById = new Map(claimed.map((row) => [row.inbox_id, row.claim_token]));
    if (claimed.some((row) => !records.has(row.inbox_id))) throw new SourceEvidenceStateCorrupt();
    return inboxIds.flatMap((inboxId) => {
      const record = records.get(inboxId);
      const claimToken = claimedById.get(inboxId);
      if (record === undefined || claimToken === undefined) return [];
      return [{ record, claimToken, claimedAtMs, leaseUntilMs }];
    });
  }

  renewConnectorInboxClaim(inboxId: string, claimToken: string, leaseUntilMs: number): boolean {
    return this.db.run(RENEW_CONNECTOR_INBOX_SQL, leaseUntilMs, inboxId, claimToken).changes === 1;
  }

  releaseConnectorInboxClaim(inboxId: string, claimToken: string, restoreStatus: 'accepted' | 'retry_wait'): void {
    this.requireTransition(this.db.run(RELEASE_CONNECTOR_INBOX_SQL, restoreStatus, inboxId, claimToken).changes);
  }

  completeConnectorInboxClaim(inboxId: string, claimToken: string, sourceRevisionId: string): void {
    this.requireTransition(this.db.run(COMPLETE_CONNECTOR_INBOX_SQL, Date.now(), inboxId, claimToken, sourceRevisionId).changes);
  }

  discardConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void {
    this.finish(inboxId, claimToken, 'discarded', errorCode, false);
  }

  retryConnectorInboxClaim(inboxId: string, claimToken: string, dueAtMs: number, errorCode: string): void {
    this.requireTransition(this.db.run(RETRY_CONNECTOR_INBOX_SQL, dueAtMs, errorCode, inboxId, claimToken).changes);
  }

  failConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void {
    this.finish(inboxId, claimToken, 'failed', errorCode, true);
  }

  recoverExpiredConnectorInboxClaims(nowMs: number): number {
    return this.db.run(RECOVER_EXPIRED_CONNECTOR_INBOX_SQL, nowMs, nowMs).changes;
  }

  purgeTerminalConnectorInbox(beforeMs: number, limit: number): number {
    return this.db.run(
      `DELETE FROM se_connector_inbox
       WHERE inbox_id IN (
         SELECT inbox.inbox_id FROM se_connector_inbox AS inbox
         JOIN se_connector_turns AS turn USING (connector_turn_id)
         WHERE inbox.status IN ('committed', 'discarded', 'failed') AND inbox.processed_at_ms < ?
         ORDER BY inbox.processed_at_ms, turn.acceptance_seq LIMIT ?
       )`,
      beforeMs,
      limit,
    ).changes;
  }

  connectorInboxFailureSummary(): SourceConnectorFailureSummary | null {
    const latest = this.db.get<{
      inbox_id: string;
      event_kind: SourceConnectorFailureSummary['latestEventKind'];
      last_error_code: string;
      retry_count: number;
    }>(LATEST_FAILED_CONNECTOR_SQL);
    if (latest === undefined) return null;
    return {
      count: this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_connector_inbox WHERE status = 'failed'`)?.count ?? 0,
      latestInboxId: latest.inbox_id,
      latestEventKind: latest.event_kind,
      latestErrorCode: latest.last_error_code,
      latestAttempts: latest.retry_count,
    };
  }

  bindConnectorTurnRevision(connectorTurnId: string, sourceRevisionId: string, committedAtMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_connector_turns
       SET source_revision_id = ?, committed_at_ms = ?
       WHERE connector_turn_id = ? AND source_revision_id IS NULL`,
        sourceRevisionId,
        committedAtMs,
        connectorTurnId,
      ).changes === 1
    );
  }

  private finish(inboxId: string, claimToken: string, status: 'discarded' | 'failed', errorCode: string, incrementRetryCount: boolean): void {
    this.requireTransition(this.db.run(FINISH_CONNECTOR_INBOX_SQL, status, Date.now(), errorCode, incrementRetryCount ? 1 : 0, inboxId, claimToken).changes);
  }

  private requireTransition(changes: number): void {
    if (changes !== 1) throw new SourceEvidenceStateCorrupt();
  }
}
