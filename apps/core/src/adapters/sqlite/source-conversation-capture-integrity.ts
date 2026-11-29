import { adjacentHookConversationTarget } from '../../modules/source-evidence/source-connector-capture.js';
import { stableOriginKey } from '../../modules/source-evidence/source-evidence-values.js';
import { type SourceHookConversationCut, SourceHookConversationCutSchema } from '../../modules/source-evidence/source-hook-conversation-cut-contract.js';
import type { SqliteDatabase } from './database.js';
import { type ConnectorLiveTurnRow, connectorLiveTurnFromRow } from './source-evidence-row-codec.js';
import { CONNECTOR_LIVE_FACTS_SELECT, CONNECTOR_LIVE_ORDER, CONNECTOR_LIVE_WINDOW_SQL, CONNECTOR_UNKNOWN_LIVE_QUERY } from './source-evidence-sql.js';

/** Compare the BLOB in SQLite; page only native tuple metadata into JavaScript. */
export function nativeConversationOriginIssue(db: Pick<SqliteDatabase, 'all' | 'get'>): string | null {
  let after: string | null = null;
  for (;;) {
    const page: { source_id: string; origin_agent_id: string; connector_installation_id: string; native_session_id: string }[] = db.all(
      `SELECT source_id, origin_agent_id, connector_installation_id, native_session_id FROM se_sources
       WHERE source_kind = 'AGENT_CONVERSATION' AND origin_agent_id IS NOT NULL
         AND connector_installation_id IS NOT NULL AND native_session_id IS NOT NULL
         ${after === null ? '' : 'AND source_id > ? COLLATE BINARY'} ORDER BY source_id COLLATE BINARY LIMIT 500`,
      ...(after === null ? [] : [after]),
    );
    if (page.length === 0) return null;
    for (const row of page) {
      const identity = [row.origin_agent_id, row.connector_installation_id, row.native_session_id];
      if (
        row.source_id.length === 0 ||
        identity.some((value) => value.length === 0) ||
        db.get(
          "SELECT 1 FROM se_sources WHERE source_id = ? AND typeof(stable_origin_key) = 'blob' AND stable_origin_key = ?",
          row.source_id,
          stableOriginKey('AGENT_CONVERSATION', identity),
        ) === undefined
      )
        return 'native conversation stable origin does not match its canonical identity';
    }
    after = page.at(-1)!.source_id;
  }
}

/** SE-owned relational checks shared by migration and authenticated restore. */
export function conversationCaptureLogicalIssue(db: Pick<SqliteDatabase, 'all' | 'get'>): string | null {
  const originIssue = nativeConversationOriginIssue(db);
  if (originIssue !== null) return originIssue;
  if (
    db.get(`SELECT 1 FROM se_conversation_heads AS head
      LEFT JOIN se_sources AS source ON source.source_id = head.active_source_id
      WHERE head.active_source_id IS NOT NULL AND (
        source.source_id IS NULL OR source.source_kind <> 'AGENT_CONVERSATION' OR source.lifecycle_state <> 'ACTIVE'
        OR source.user_id <> head.user_id OR source.origin_agent_id IS NOT head.agent_registration_id
        OR source.connector_installation_id IS NOT head.connector_installation_id OR source.native_session_id IS NOT head.native_session_id
        OR source.conversation_capture_generation <> head.generation
      ) LIMIT 1`) !== undefined
  )
    return 'conversation head does not name its active capture Source';
  // The head primary key bounds each join. Do not perform a per-head scan of
  // every Source or infer generation from Source creation time.
  if (
    db.get(`SELECT 1 FROM se_sources AS source
      LEFT JOIN se_conversation_heads AS head ON head.user_id = source.user_id
        AND head.agent_registration_id = source.origin_agent_id AND head.connector_installation_id = source.connector_installation_id
        AND head.native_session_id = source.native_session_id
      WHERE source.source_kind = 'AGENT_CONVERSATION' AND source.origin_agent_id IS NOT NULL
        AND source.connector_installation_id IS NOT NULL AND source.native_session_id IS NOT NULL AND (
          head.user_id IS NULL
          OR (source.lifecycle_state = 'ACTIVE' AND (
            head.active_source_id IS NOT source.source_id OR head.generation <> source.conversation_capture_generation
          ))
          OR (source.lifecycle_state <> 'ACTIVE' AND head.generation <= source.conversation_capture_generation)
        ) LIMIT 1`) !== undefined
  )
    return 'native capture Source and conversation head generations disagree';
  if (
    db.get(`SELECT 1 FROM se_connector_turns AS turn
      LEFT JOIN se_sources AS source ON source.source_id = turn.capture_source_id
      LEFT JOIN se_source_revisions AS revision ON revision.source_revision_id = turn.source_revision_id
      WHERE source.source_id IS NULL OR source.source_kind <> 'AGENT_CONVERSATION'
        OR source.origin_agent_id IS NOT turn.agent_registration_id
        OR source.connector_installation_id IS NOT turn.connector_installation_id OR source.native_session_id IS NOT turn.native_session_id
        OR (turn.source_revision_id IS NOT NULL AND (revision.source_revision_id IS NULL OR revision.source_id <> turn.capture_source_id))
      LIMIT 1`) !== undefined
  )
    return 'accepted native turn or revision is not bound to its exact capture Source';
  // The canonical native turn prefix bounds this lookup to one accepted family.
  if (
    db.get(`SELECT 1 FROM se_connector_turns AS turn WHERE EXISTS (
      SELECT 1 FROM se_connector_turns AS family WHERE family.agent_registration_id = turn.agent_registration_id
        AND family.connector_installation_id = turn.connector_installation_id AND family.native_session_id = turn.native_session_id
        AND family.native_turn_id = turn.native_turn_id AND family.capture_source_id <> turn.capture_source_id
    ) LIMIT 1`) !== undefined
  )
    return 'native turn family has more than one accepted capture Source';
  if (
    db.get(`SELECT 1 FROM se_connector_turns AS turn
      JOIN se_conversation_history_ranges AS range ON range.history_range_id = turn.history_range_id
      JOIN se_conversation_history_streams AS stream USING (history_stream_id)
      JOIN se_sources AS source ON source.source_id = turn.capture_source_id
      WHERE stream.user_id <> source.user_id OR stream.agent_registration_id <> turn.agent_registration_id
        OR stream.connector_installation_id <> turn.connector_installation_id OR stream.native_session_id <> turn.native_session_id
      LIMIT 1`) !== undefined
  )
    return 'accepted history range and capture Source identities disagree';
  return db.get<{ version: number }>('SELECT schema_version AS version FROM sl_schema_metadata')!.version >= 66 ? hookConversationOrderIssue(db) : null;
}

/** Current runtime backups preserve accepted cuts and allocator holes exactly. */
function hookConversationOrderIssue(db: Pick<SqliteDatabase, 'all' | 'get'>): string | null {
  if (
    db.get(`SELECT 1 WHERE
      (SELECT COUNT(*) FROM sqlite_sequence WHERE name = 'se_connector_turns') > 1
      OR EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'se_connector_turns' AND (typeof(seq) <> 'integer' OR seq < 0))
      OR COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'), 0)
        < MAX(COALESCE((SELECT MAX(acceptance_seq) FROM se_connector_turns), 0),
          COALESCE((SELECT MAX(first_live_observation_seq) FROM se_connector_turns WHERE first_live_observation_seq IS NOT NULL), 0))
      OR EXISTS (SELECT 1 FROM se_connector_turns WHERE live_order_unknown_before_seq IS NOT NULL AND (
        live_order_unknown_before_seq > COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'), 0)
        OR live_order_unknown_before_seq < MAX(0, acceptance_seq)))
      OR EXISTS (SELECT 1 FROM se_connector_turns AS observed WHERE observed.first_live_observation_seq IS NOT NULL
        AND (observed.first_live_observation_seq <= observed.acceptance_seq
          OR EXISTS (SELECT 1 FROM se_connector_turns AS accepted WHERE accepted.acceptance_seq = observed.first_live_observation_seq)))`) !== undefined
  )
    return 'conversation LIVE observation order disagrees with its original allocator';
  // Migration validation must still read pre-message schemas before upgrading them.
  const version = db.get<{ version: number }>('SELECT schema_version AS version FROM sl_schema_metadata')!.version;
  const windowSql =
    version >= 72
      ? CONNECTOR_LIVE_WINDOW_SQL
      : `${CONNECTOR_LIVE_FACTS_SELECT.replace(', native_event_json AS nativeEventJson', '')}
    WHERE capture_source_id = ? AND (${CONNECTOR_LIVE_ORDER}) < ? ORDER BY (${CONNECTOR_LIVE_ORDER}) DESC LIMIT 2`;
  let after: string | null = null;
  for (;;) {
    const rows: { connector_turn_id: string; hook_target_cut_json: string }[] = db.all(
      `SELECT connector_turn_id, hook_target_cut_json FROM se_connector_turns WHERE hook_target_cut_json IS NOT NULL
       ${after === null ? '' : 'AND connector_turn_id > ? COLLATE BINARY'} ORDER BY connector_turn_id COLLATE BINARY LIMIT 500`,
      ...(after === null ? [] : [after]),
    );
    if (rows.length === 0) return null;
    for (const row of rows) {
      let cut: SourceHookConversationCut;
      try {
        cut = SourceHookConversationCutSchema.parse(JSON.parse(row.hook_target_cut_json));
      } catch {
        return 'accepted Hook conversation cut is malformed';
      }
      const command = db.get<{ continuityGapCode: string | null }>(
        `SELECT continuity_gap_code AS continuityGapCode FROM se_connector_turns
         WHERE connector_turn_id = ? AND origin = 'LIVE' AND event_kind = 'USER_PROMPT_SUBMITTED'
           AND acceptance_order_known = 1 AND acceptance_seq = ? AND capture_source_id = ?
           AND agent_registration_id = ? AND connector_installation_id = ? AND native_session_id = ? AND native_turn_id = ?`,
        cut.commandTurnId,
        cut.commandAcceptanceSeq,
        cut.captureSourceId,
        cut.agentRegistrationId,
        cut.connectorInstallationId,
        cut.nativeSessionId,
        cut.commandNativeTurnId,
      );
      if (cut.commandTurnId !== row.connector_turn_id || command === undefined) return 'accepted Hook conversation cut does not match its command identity';
      const window = db.all<ConnectorLiveTurnRow>(windowSql, cut.captureSourceId, cut.commandAcceptanceSeq).map(connectorLiveTurnFromRow);
      const candidate = adjacentHookConversationTarget(
        {
          ...cut,
          nativeTurnId: cut.commandNativeTurnId,
          acceptanceSeq: cut.commandAcceptanceSeq,
          continuityGap: command.continuityGapCode === null ? null : { code: command.continuityGapCode, afterCursor: null },
        },
        window,
      );
      const unknown =
        candidate !== null &&
        (db.get(`${CONNECTOR_UNKNOWN_LIVE_QUERY} AND live_order_unknown_before_seq IS NULL LIMIT 1`, cut.captureSourceId) !== undefined ||
          db.get(`${CONNECTOR_UNKNOWN_LIVE_QUERY} AND live_order_unknown_before_seq >= ? LIMIT 1`, cut.captureSourceId, candidate.userSeq) !== undefined);
      const target = candidate !== null && !unknown ? candidate.target : null;
      if (JSON.stringify(target) !== JSON.stringify(cut.target)) return 'accepted Hook conversation cut disagrees with its original adjacent pair';
    }
    after = rows.at(-1)!.connector_turn_id;
  }
}
