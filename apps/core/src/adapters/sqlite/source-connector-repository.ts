import { agentConnectorNativeEventKey } from '@sapilume/contracts/agent-connector-contract';
import { randomUUID } from 'node:crypto';
import type {
  ConnectorEventIdentity,
  ConversationCaptureIdentity,
  SourceConnectorAcceptanceInput,
  SourceConnectorFailureSummary,
  SourceConnectorInboxClaim,
  SourceConnectorInboxRecord,
  SourceConnectorTurnRecord,
  SourceRecord,
} from '../../modules/source-evidence/source-evidence-contract.js';
import type {
  ConnectorLiveTurnFacts,
  ConnectorTurnSourceFacts,
  ConnectorTurnWithCaptureIdentity,
} from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt, stableOriginKey } from '../../modules/source-evidence/source-evidence-values.js';
import type { SourceHookConversationCut } from '../../modules/source-evidence/source-hook-conversation-cut-contract.js';
import {
  type ConnectorInboxRow,
  type ConnectorLiveTurnRow,
  type ConnectorTurnRow,
  connectorInboxFromRow,
  connectorLiveTurnFromRow,
  connectorTurnFromRow,
  hookCutFromRow,
} from './source-evidence-row-codec.js';
import {
  COMPLETE_CONNECTOR_INBOX_SQL,
  CONNECTOR_EARLIER_PENDING_SELECT,
  CONNECTOR_HAS_EARLIER_SQL,
  CONNECTOR_INBOX_SELECT,
  CONNECTOR_LIVE_FACTS_SELECT,
  CONNECTOR_LIVE_WINDOW_SQL,
  CONNECTOR_PENDING_VOLUME_SQL,
  CONNECTOR_TURN_FACTS_SELECT,
  CONNECTOR_UNKNOWN_LIVE_QUERY,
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

  findConnectorTurnByIdentity(identity: ConnectorEventIdentity): ConnectorTurnWithCaptureIdentity | null {
    const row = this.db.get<
      ConnectorTurnRow & {
        capture_source_identity_id: string | null;
        capture_source_user_id: string;
        capture_source_kind: SourceRecord['sourceKind'];
        capture_source_agent_id: string | null;
        capture_source_installation_id: string | null;
        capture_source_session_id: string | null;
      }
    >(
      `SELECT turn.connector_turn_id, inbox.inbox_id,
              turn.agent_registration_id, turn.connector_installation_id,
              turn.native_session_id, turn.native_turn_id, turn.event_kind, turn.native_event_json,
              turn.agent_session_generation_observed, turn.permission_generation_observed,
              turn.deletion_generation_observed, turn.stop_cycle, turn.stop_hook_active,
              turn.origin, turn.history_range_id, turn.history_range_fidelity, turn.live_observed_at_ms,
              turn.native_cursor, turn.continuity_gap_code, turn.continuity_gap_after_cursor,
              turn.payload_sha256, turn.cwd_hint, turn.occurred_at_ms,
              turn.captured_at_ms, turn.capture_source_id, turn.source_revision_id,
              source.source_id AS capture_source_identity_id, source.user_id AS capture_source_user_id,
              source.source_kind AS capture_source_kind, source.origin_agent_id AS capture_source_agent_id,
              source.connector_installation_id AS capture_source_installation_id,
              source.native_session_id AS capture_source_session_id
       FROM se_connector_turns AS turn
       LEFT JOIN se_connector_inbox AS inbox USING (connector_turn_id)
       LEFT JOIN se_sources AS source ON source.source_id = turn.capture_source_id
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.native_turn_id = ? AND turn.event_kind = ? AND turn.native_event_key = ?`,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
      identity.eventKind,
      agentConnectorNativeEventKey(identity.nativeEvent),
    );
    if (row === undefined) return null;
    const turn = connectorTurnFromRow(row);
    if (turn === null) throw new SourceEvidenceStateCorrupt();
    return {
      turn,
      captureSourceIdentity:
        row.capture_source_identity_id === null
          ? null
          : {
              sourceId: row.capture_source_identity_id,
              userId: row.capture_source_user_id,
              sourceKind: row.capture_source_kind,
              originAgentId: row.capture_source_agent_id,
              connectorInstallationId: row.capture_source_installation_id,
              nativeSessionId: row.capture_source_session_id,
            },
    };
  }

  findConnectorTurnFamily(identity: Omit<ConnectorEventIdentity, 'eventKind'>): readonly ConnectorTurnSourceFacts[] {
    return this.db.all<ConnectorTurnSourceFacts>(
      `${CONNECTOR_TURN_FACTS_SELECT} WHERE agent_registration_id = ? AND connector_installation_id = ?
        AND native_session_id = ? AND native_turn_id = ?`,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
    );
  }

  findConversationHead(input: ConversationCaptureIdentity): { generation: number; activeSourceId: string | null } | null {
    return (
      this.db.get<{ generation: number; activeSourceId: string | null }>(
        `SELECT generation, active_source_id AS activeSourceId FROM se_conversation_heads
       WHERE user_id = ? AND agent_registration_id = ? AND connector_installation_id = ? AND native_session_id = ?`,
        input.userId,
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.nativeSessionId,
      ) ?? null
    );
  }

  /** Called inside the acceptance transaction, after global event/family lookup. */
  ensureConversationSource(input: ConversationCaptureIdentity): SourceRecord {
    const head = this.findConversationHead(input);
    if (head?.activeSourceId != null) {
      const source = this.findSourceById(head.activeSourceId);
      if (source === null || source.lifecycleState !== 'ACTIVE' || source.conversationCaptureGeneration !== head.generation)
        throw new SourceEvidenceStateCorrupt();
      return source;
    }
    const source = this.insertSource({
      userId: input.userId,
      sourceKind: 'AGENT_CONVERSATION',
      conversationCaptureGeneration: head?.generation ?? 0,
      stableOriginKey: stableOriginKey('AGENT_CONVERSATION', [input.agentRegistrationId, input.connectorInstallationId, input.nativeSessionId]),
      originAgentId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
      organization: { displayName: null, observedPathHint: null },
    });
    const published =
      head === null
        ? this.db.run(
            `INSERT INTO se_conversation_heads
           (user_id, agent_registration_id, connector_installation_id, native_session_id, generation, active_source_id)
           VALUES (?, ?, ?, ?, 0, ?)`,
            input.userId,
            input.agentRegistrationId,
            input.connectorInstallationId,
            input.nativeSessionId,
            source.sourceId,
          )
        : this.db.run(
            `UPDATE se_conversation_heads SET active_source_id = ? WHERE user_id = ?
           AND agent_registration_id = ? AND connector_installation_id = ? AND native_session_id = ?
           AND generation = ? AND active_source_id IS NULL`,
            source.sourceId,
            input.userId,
            input.agentRegistrationId,
            input.connectorInstallationId,
            input.nativeSessionId,
            head.generation,
          );
    if (published.changes !== 1) throw new SourceEvidenceStateCorrupt();
    return source;
  }

  findConnectorInboxByIdentity(identity: ConnectorEventIdentity): SourceConnectorInboxRecord | null {
    return connectorInboxFromRow(
      this.db.get<ConnectorInboxRow>(
        `${CONNECTOR_INBOX_SELECT}
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.native_turn_id = ? AND turn.event_kind = ? AND turn.native_event_key = ?`,
        identity.agentRegistrationId,
        identity.connectorInstallationId,
        identity.nativeSessionId,
        identity.nativeTurnId,
        identity.eventKind,
        agentConnectorNativeEventKey(identity.nativeEvent),
      ),
    );
  }

  insertConnectorAcceptance(input: SourceConnectorAcceptanceInput, captureSourceId: string): SourceConnectorInboxRecord {
    const historyRange =
      input.historyRangeId == null
        ? null
        : this.db.get<{ fidelity: SourceConnectorTurnRecord['historyRangeFidelity'] }>(
            `SELECT range.fidelity FROM se_conversation_history_ranges AS range
       JOIN se_conversation_history_streams AS stream USING (history_stream_id)
       WHERE range.history_range_id = ? AND stream.agent_registration_id = ?
         AND stream.connector_installation_id = ? AND stream.native_session_id = ?
         AND stream.user_id = ? AND range.import_operation_id IS NOT NULL AND range.fidelity != 'UNAVAILABLE'`,
            input.historyRangeId,
            input.agentRegistrationId,
            input.connectorInstallationId,
            input.nativeSessionId,
            input.userId,
          );
    if (input.historyRangeId != null && (input.origin !== 'HISTORY_BACKFILL' || historyRange == null)) throw new SourceEvidenceStateCorrupt();
    const connectorTurnId = randomUUID();
    const inboxId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO se_connector_turns
         (connector_turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, event_kind, native_event_key, native_event_json,
          agent_session_generation_observed, permission_generation_observed,
          deletion_generation_observed, stop_cycle, origin, native_cursor,
          continuity_gap_code, continuity_gap_after_cursor, payload_sha256, cwd_hint,
          stop_hook_active, occurred_at_ms, captured_at_ms, accepted_at_ms, history_range_id, history_range_fidelity, capture_source_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      connectorTurnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.eventKind,
      agentConnectorNativeEventKey(input.nativeEvent),
      input.nativeEvent == null ? null : JSON.stringify(input.nativeEvent),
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
      captureSourceId,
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

  noteConnectorLiveObservation(connectorTurnId: string, capturedAtMs: number, hasGap: boolean): void {
    const rows = this.db.all<{ allocatorRowId: number | null; value: string | null; storage: string; accepted: string | null; observed: string | null }>(
      `SELECT allocator.rowid AS allocatorRowId, CAST(allocator.seq AS TEXT) AS value, typeof(allocator.seq) AS storage,
        (SELECT CAST(acceptance_seq AS TEXT) FROM se_connector_turns WHERE acceptance_seq > 0 ORDER BY acceptance_seq DESC LIMIT 1) AS accepted,
        (SELECT CAST(first_live_observation_seq AS TEXT) FROM se_connector_turns
          WHERE first_live_observation_seq IS NOT NULL ORDER BY first_live_observation_seq DESC LIMIT 1) AS observed
       FROM (SELECT 1) LEFT JOIN sqlite_sequence AS allocator ON allocator.name = 'se_connector_turns' LIMIT 2`,
    );
    const sequence = rows[0];
    if (
      rows.length !== 1 ||
      sequence === undefined ||
      (sequence.allocatorRowId !== null && (sequence.storage !== 'integer' || sequence.value === null || !/^\d+$/.test(sequence.value)))
    )
      throw new SourceEvidenceStateCorrupt();
    const highWater = BigInt(sequence.value ?? '0');
    if (highWater < BigInt(sequence.accepted ?? '0') || highWater < BigInt(sequence.observed ?? '0') || highWater >= BigInt(Number.MAX_SAFE_INTEGER))
      throw new SourceEvidenceStateCorrupt();
    const next = highWater + 1n;
    if (sequence.allocatorRowId === null) this.db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('se_connector_turns', ?)", next);
    else this.db.run("UPDATE sqlite_sequence SET seq = ? WHERE name = 'se_connector_turns'", next);
    const updated = this.db.run(
      `UPDATE se_connector_turns SET live_observed_at_ms = ?, first_live_observation_seq = ?, first_live_observation_has_gap = ?
         WHERE connector_turn_id = ? AND origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NULL`,
      capturedAtMs,
      next,
      hasGap ? 1 : 0,
      connectorTurnId,
    );
    if (updated.changes !== 1) throw new SourceEvidenceStateCorrupt();
  }

  connectorLiveWindow(captureSourceId: string, beforeSeq: number): readonly ConnectorLiveTurnFacts[] {
    return this.liveTurnRows(CONNECTOR_LIVE_WINDOW_SQL, captureSourceId, beforeSeq);
  }

  connectorLiveTurn(connectorTurnId: string): ConnectorLiveTurnFacts | null {
    return this.liveTurnRows(`${CONNECTOR_LIVE_FACTS_SELECT} WHERE connector_turn_id = ?`, connectorTurnId)[0] ?? null;
  }

  private liveTurnRows(sql: string, ...parameters: readonly (string | number)[]): ConnectorLiveTurnFacts[] {
    return this.db.all<ConnectorLiveTurnRow>(sql, ...parameters).map(connectorLiveTurnFromRow);
  }

  hasUnknownConnectorLiveOrderSince(captureSourceId: string, lowerSeq: number): boolean {
    const query = CONNECTOR_UNKNOWN_LIVE_QUERY;
    return (
      this.db.get(`${query} AND live_order_unknown_before_seq IS NULL LIMIT 1`, captureSourceId) !== undefined ||
      this.db.get(`${query} AND live_order_unknown_before_seq >= ? LIMIT 1`, captureSourceId, lowerSeq) !== undefined
    );
  }

  freezeConnectorHookCut(cut: SourceHookConversationCut): void {
    const result = this.db.run(
      `UPDATE se_connector_turns SET hook_target_cut_json = ?
      WHERE connector_turn_id = ? AND hook_target_cut_json IS NULL AND origin = 'LIVE'
        AND event_kind = 'USER_PROMPT_SUBMITTED' AND acceptance_seq = ?`,
      JSON.stringify(cut),
      cut.commandTurnId,
      cut.commandAcceptanceSeq,
    );
    if (result.changes !== 1) throw new SourceEvidenceStateCorrupt();
  }

  readConnectorHookCut(connectorTurnId: string): SourceHookConversationCut | null | undefined {
    const sql = CONNECTOR_TURN_FACTS_SELECT.replace('FROM se_connector_turns', ', hook_target_cut_json AS hookTargetCutJson FROM se_connector_turns');
    const row = this.db.get<ConnectorTurnSourceFacts & { hookTargetCutJson: string | null }>(`${sql} WHERE connector_turn_id = ?`, connectorTurnId);
    if (row === undefined) return undefined;
    if (row.origin !== 'LIVE' || row.eventKind !== 'USER_PROMPT_SUBMITTED') throw new SourceEvidenceStateCorrupt();
    const cut = hookCutFromRow(row.hookTargetCutJson);
    if (
      cut !== null &&
      (cut.commandTurnId !== row.connectorTurnId ||
        cut.commandAcceptanceSeq !== row.acceptanceSeq ||
        cut.captureSourceId !== row.captureSourceId ||
        cut.agentRegistrationId !== row.agentRegistrationId ||
        cut.connectorInstallationId !== row.connectorInstallationId ||
        cut.nativeSessionId !== row.nativeSessionId ||
        cut.commandNativeTurnId !== row.nativeTurnId)
    )
      throw new SourceEvidenceStateCorrupt();
    return cut;
  }

  getConnectorInbox(inboxId: string): SourceConnectorInboxRecord | null {
    return connectorInboxFromRow(this.db.get<ConnectorInboxRow>(`${CONNECTOR_INBOX_SELECT} WHERE inbox.inbox_id = ?`, inboxId));
  }

  connectorInboxPendingVolume(): { rows: number; payloadBytes: number } {
    const row = this.db.get<{ rows: number; bytes: number }>(CONNECTOR_PENDING_VOLUME_SQL);
    return { rows: row?.rows ?? 0, payloadBytes: row?.bytes ?? 0 };
  }

  hasEarlierConnectorInboxEvent(inboxId: string): boolean {
    return this.db.get(CONNECTOR_HAS_EARLIER_SQL, inboxId) !== undefined;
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
           SELECT 1 FROM se_connector_turns AS turn
           WHERE turn.connector_turn_id = se_connector_inbox.connector_turn_id
             AND EXISTS (${CONNECTOR_EARLIER_PENDING_SELECT})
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
