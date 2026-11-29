import { randomUUID } from 'node:crypto';
import { SourceEvidenceStateCorrupt, stableOriginKey } from '../../modules/source-evidence/source-evidence-values.js';
import type { SqliteDatabase } from './database.js';
import { nativeConversationOriginIssue } from './source-conversation-capture-integrity.js';

interface NativeIdentity {
  agent_registration_id: string;
  connector_installation_id: string;
  native_session_id: string;
}

interface LegacyNativeSource extends NativeIdentity {
  source_id: string;
  user_id: string;
  source_kind: string;
}

interface LegacyTurn extends NativeIdentity {
  connector_turn_id: string;
  native_turn_id: string;
  source_revision_id: string | null;
  history_range_id: string | null;
}

const SOURCE_IDENTITY_COLUMNS = `source_id, user_id, source_kind,
  origin_agent_id AS agent_registration_id, connector_installation_id, native_session_id`;

function origin(identity: NativeIdentity): Buffer {
  const fields = [identity.agent_registration_id, identity.connector_installation_id, identity.native_session_id];
  if (fields.some((value) => typeof value !== 'string' || value.length === 0)) throw new SourceEvidenceStateCorrupt();
  return stableOriginKey('AGENT_CONVERSATION', fields);
}

function validateSource(
  db: Pick<SqliteDatabase, 'all' | 'get' | 'run' | 'exec'>,
  source: LegacyNativeSource | undefined,
  userId: string | null,
  identity: NativeIdentity,
): LegacyNativeSource {
  if (
    source === undefined ||
    typeof source.source_id !== 'string' ||
    source.source_id.length === 0 ||
    source.user_id !== userId ||
    source.source_kind !== 'AGENT_CONVERSATION' ||
    source.agent_registration_id !== identity.agent_registration_id ||
    source.connector_installation_id !== identity.connector_installation_id ||
    source.native_session_id !== identity.native_session_id ||
    db.get(
      "SELECT 1 FROM se_sources WHERE source_id = ? AND typeof(stable_origin_key) = 'blob' AND stable_origin_key = ?",
      source.source_id,
      origin(identity),
    ) === undefined
  )
    throw new SourceEvidenceStateCorrupt();
  return source;
}

function revisionSource(
  db: Pick<SqliteDatabase, 'all' | 'get' | 'run' | 'exec'>,
  revisionId: string,
  userId: string,
  identity: NativeIdentity,
): LegacyNativeSource {
  const revision = db.get<{ source_id: string }>('SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?', revisionId);
  if (revision === undefined) throw new SourceEvidenceStateCorrupt();
  return validateSource(
    db,
    db.get<LegacyNativeSource>(`SELECT ${SOURCE_IDENTITY_COLUMNS} FROM se_sources WHERE source_id = ?`, revision.source_id),
    userId,
    identity,
  );
}

function sourceForTurn(db: Pick<SqliteDatabase, 'all' | 'get' | 'run' | 'exec'>, turn: LegacyTurn, userId: string): string {
  if (turn.source_revision_id !== null) return revisionSource(db, turn.source_revision_id, userId, turn).source_id;
  const key = origin(turn);
  const existing = db.get<LegacyNativeSource>(
    `SELECT ${SOURCE_IDENTITY_COLUMNS} FROM se_sources
     WHERE user_id = ? AND source_kind = 'AGENT_CONVERSATION' AND stable_origin_key = ?`,
    userId,
    key,
  );
  if (existing !== undefined) return validateSource(db, existing, userId, turn).source_id;
  // This is the actual missing generation-zero Source, not a fabricated
  // revision, payload, USER event, or recoverable job. The migration owns its TX.
  const sourceId = randomUUID();
  const nowMs = Date.now();
  db.run(
    `INSERT INTO se_sources (source_id, user_id, source_kind, stable_origin_key,
       origin_agent_id, connector_installation_id, native_session_id,
       source_generation, lifecycle_state, created_at_ms)
     VALUES (?, ?, 'AGENT_CONVERSATION', ?, ?, ?, ?, 1, 'ACTIVE', ?)`,
    sourceId,
    userId,
    key,
    turn.agent_registration_id,
    turn.connector_installation_id,
    turn.native_session_id,
    nowMs,
  );
  db.run(
    `INSERT INTO se_source_organizations
       (source_id, display_name, folder_id, observed_path_hint, organization_revision, updated_at_ms)
     VALUES (?, NULL, NULL, NULL, 1, ?)`,
    sourceId,
    nowMs,
  );
  return sourceId;
}

function validateHistory(db: Pick<SqliteDatabase, 'all' | 'get' | 'run' | 'exec'>, turn: LegacyTurn, userId: string): void {
  if (turn.history_range_id === null) return;
  const history = db.get<NativeIdentity & { user_id: string }>(
    `SELECT stream.user_id, stream.agent_registration_id, stream.connector_installation_id, stream.native_session_id
     FROM se_conversation_history_ranges AS range
     JOIN se_conversation_history_streams AS stream USING (history_stream_id)
     WHERE range.history_range_id = ?`,
    turn.history_range_id,
  );
  if (
    history?.user_id !== userId ||
    history.agent_registration_id !== turn.agent_registration_id ||
    history.connector_installation_id !== turn.connector_installation_id ||
    history.native_session_id !== turn.native_session_id
  )
    throw new SourceEvidenceStateCorrupt();
}

/** Called only inside the original v64 migration transaction, before its SQL. */
export function prepareConversationCaptureBindings(db: Pick<SqliteDatabase, 'all' | 'get' | 'run' | 'exec'>): void {
  const users = db.all<{ user_id: string }>('SELECT user_id FROM uc_users LIMIT 2');
  if (users.length > 1) throw new SourceEvidenceStateCorrupt();
  const userId = users[0]?.user_id ?? null;
  // main-schema scratch follows SQLite's page/cache policy; TEMP would retain
  // the entire mapping in RAM under the production temp_store=MEMORY policy.
  db.exec(`CREATE TABLE se_capture_binding_v64 (
    connector_turn_id TEXT PRIMARY KEY NOT NULL,
    capture_source_id TEXT NOT NULL
  )`);
  if (
    nativeConversationOriginIssue(db) !== null ||
    db.get(
      `SELECT 1 FROM se_sources
    WHERE source_kind = 'AGENT_CONVERSATION' AND origin_agent_id IS NOT NULL AND connector_installation_id IS NOT NULL
      AND native_session_id IS NOT NULL AND user_id IS NOT ? LIMIT 1`,
      userId,
    ) !== undefined
  )
    throw new SourceEvidenceStateCorrupt();
  let afterTurn: string | null = null;
  for (;;) {
    const page: LegacyTurn[] = db.all<LegacyTurn>(
      `SELECT connector_turn_id, agent_registration_id, connector_installation_id,
         native_session_id, native_turn_id, source_revision_id, history_range_id
       FROM se_connector_turns ${afterTurn === null ? '' : 'WHERE connector_turn_id > ? COLLATE BINARY'}
       ORDER BY connector_turn_id COLLATE BINARY LIMIT 500`,
      ...(afterTurn === null ? [] : [afterTurn]),
    );
    if (page.length === 0) break;
    if (userId === null) throw new SourceEvidenceStateCorrupt();
    for (const turn of page) {
      if (typeof turn.connector_turn_id !== 'string' || turn.connector_turn_id.length === 0 || turn.native_turn_id.length === 0)
        throw new SourceEvidenceStateCorrupt();
      validateHistory(db, turn, userId);
      const sourceId = sourceForTurn(db, turn, userId);
      // The original five-column UNIQUE prefix bounds a family to two events.
      const family = db.all<{ source_revision_id: string | null; capture_source_id: string | null }>(
        `SELECT turn.source_revision_id, binding.capture_source_id FROM se_connector_turns AS turn
         LEFT JOIN se_capture_binding_v64 AS binding USING (connector_turn_id)
         WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
           AND turn.native_session_id = ? AND turn.native_turn_id = ? LIMIT 2`,
        turn.agent_registration_id,
        turn.connector_installation_id,
        turn.native_session_id,
        turn.native_turn_id,
      );
      for (const event of family) {
        if (
          (event.capture_source_id !== null && event.capture_source_id !== sourceId) ||
          (event.source_revision_id !== null && revisionSource(db, event.source_revision_id, userId, turn).source_id !== sourceId)
        )
          throw new SourceEvidenceStateCorrupt();
      }
      db.run('INSERT INTO se_capture_binding_v64 (connector_turn_id, capture_source_id) VALUES (?, ?)', turn.connector_turn_id, sourceId);
    }
    afterTurn = page.at(-1)!.connector_turn_id;
  }
  const counts = db.get<{ turns: number; bindings: number }>(
    `SELECT (SELECT count(*) FROM se_connector_turns) AS turns, (SELECT count(*) FROM se_capture_binding_v64) AS bindings`,
  );
  if (counts === undefined || counts.turns !== counts.bindings) throw new SourceEvidenceStateCorrupt();
}
