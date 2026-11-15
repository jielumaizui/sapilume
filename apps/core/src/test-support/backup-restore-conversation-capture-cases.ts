import { expect, it } from 'vitest';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from '../adapters/sqlite/backup-restore-support.js';
import { conversationCaptureLogicalIssue } from '../adapters/sqlite/source-conversation-capture-integrity.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { stableOriginKey } from '../modules/source-evidence/source-evidence-values.js';

function seedRestoreNativeSource(db: SqliteDatabase, id: string, session: string, generation: number) {
  db.run("INSERT OR IGNORE INTO uc_agent_registrations VALUES ('capture-agent','codex','capture-fixture',1,1)");
  db.run(
    `INSERT INTO se_sources (
    source_id,user_id,source_kind,stable_origin_key,origin_agent_id,connector_installation_id,
    native_session_id,source_generation,conversation_capture_generation,lifecycle_state,created_at_ms
  ) VALUES (?,'user-1','AGENT_CONVERSATION',?,'capture-agent','capture-installation',?,1,?,'ACTIVE',1)`,
    id,
    stableOriginKey('AGENT_CONVERSATION', ['capture-agent', 'capture-installation', session]),
    session,
    generation,
  );
  db.run(
    `INSERT INTO se_source_organizations
    (source_id,display_name,folder_id,observed_path_hint,organization_revision,updated_at_ms)
    VALUES (?,NULL,NULL,NULL,1,1)`,
    id,
  );
}
function seedRestoreNativeHead(db: SqliteDatabase, session: string, generation: number, sourceId: string | null) {
  db.run(
    `INSERT INTO se_conversation_heads VALUES
    ('user-1','capture-agent','capture-installation',?,?,?)`,
    session,
    generation,
    sourceId,
  );
}
function seedRestoreTombstone(db: SqliteDatabase, target: string, linkedSource: string | null) {
  db.run("INSERT INTO dl_deletion_generations VALUES ('SOURCE',?,1,1)", target);
  db.run(
    `INSERT INTO dl_deletion_tombstones
    (tombstone_id,target_type,target_key,generation,source_generation,source_id,created_at_ms)
    VALUES (?,'SOURCE',?,1,1,?,1)`,
    `tombstone:${target}`,
    target,
    linkedSource,
  );
}

export function registerConversationCaptureRestoreCases(
  createDatabase: (installationId: string, grantState: 'granted' | 'revoked') => { readonly db: SqliteDatabase },
): void {
  it.each(['active-linked', 'active-target-key', 'older-source-new-head'] as const)('reconciles the exact native capture Source only: %s', (kind) => {
    const archived = createDatabase('archive-installation', 'granted');
    const current = createDatabase('current-installation', 'revoked');
    const oldId = 'capture-source-old';
    const newId = 'capture-source-new';
    seedRestoreNativeSource(archived.db, oldId, 'native-session', 0);
    seedRestoreNativeHead(archived.db, 'native-session', 0, oldId);
    // A source-linked current tombstone has a corresponding retired Source.
    // target-key mode intentionally covers the supported null source FK form.
    if (kind !== 'active-target-key') {
      seedRestoreNativeSource(current.db, oldId, 'native-session', 0);
      current.db.run("UPDATE se_sources SET lifecycle_state='CONTENT_REMOVED' WHERE source_id=?", oldId);
      seedRestoreNativeHead(current.db, 'native-session', 1, null);
    }
    seedRestoreTombstone(current.db, oldId, kind === 'active-target-key' ? null : oldId);
    if (kind === 'older-source-new-head') {
      // Persisted archive already has an older retired Source and newer active
      // Source on the same canonical tuple. No trigger is disabled.
      archived.db.run("UPDATE se_conversation_heads SET generation=1,active_source_id=NULL WHERE native_session_id='native-session'");
      archived.db.run("UPDATE se_sources SET lifecycle_state='CONTENT_REMOVED' WHERE source_id=?", oldId);
      seedRestoreNativeSource(archived.db, newId, 'native-session', 1);
      archived.db.run("UPDATE se_conversation_heads SET active_source_id=? WHERE native_session_id='native-session'", newId);
    }
    expect(conversationCaptureLogicalIssue(archived.db)).toBeNull();
    const security = captureCurrentSecurityState(current.db);
    const reconcile = () =>
      reconcileRestoredDatabase({
        staging: archived.db,
        current: security,
        installationId: 'current-installation',
        controlCenterPort: 43119,
        now: 10,
      });
    expect(reconcile()).toMatchObject({ outcome: 'merged' });
    const head = () => archived.db.get("SELECT generation,active_source_id FROM se_conversation_heads WHERE native_session_id='native-session'");
    const expected = { generation: 1, active_source_id: kind === 'older-source-new-head' ? newId : null };
    expect(head()).toEqual(expected);
    expect(archived.db.get('SELECT lifecycle_state FROM se_sources WHERE source_id=?', oldId)).toEqual({ lifecycle_state: 'CONTENT_REMOVED' });
    if (kind === 'older-source-new-head')
      expect(archived.db.get('SELECT lifecycle_state FROM se_sources WHERE source_id=?', newId)).toEqual({ lifecycle_state: 'ACTIVE' });
    expect(conversationCaptureLogicalIssue(archived.db)).toBeNull();
    // A second explicit reconciliation changes restore epoch/permission
    // observations normally; it must not advance an already retired head again.
    expect(reconcile()).toMatchObject({ outcome: 'merged' });
    expect(head()).toEqual(expected);
    expect(archived.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it.each([true, false])('bounds restore head retirement without rejecting an unrelated MAX head (matched: %s)', (matched) => {
    const archived = createDatabase('archive-installation', 'granted');
    const current = createDatabase('current-installation', 'revoked');
    seedRestoreNativeSource(archived.db, 'source-max', 'session-max', Number.MAX_SAFE_INTEGER);
    seedRestoreNativeHead(archived.db, 'session-max', Number.MAX_SAFE_INTEGER, 'source-max');
    seedRestoreNativeSource(archived.db, 'source-normal', 'session-normal', 0);
    seedRestoreNativeHead(archived.db, 'session-normal', 0, 'source-normal');
    // Synthetic persisted boundary input, using the supported target-key-only
    // tombstone form. This is not a claim that normal Delete can overflow MAX.
    seedRestoreTombstone(current.db, matched ? 'source-max' : 'source-normal', null);
    const security = captureCurrentSecurityState(current.db);
    const relevantSnapshot = () => ({
      installation: archived.db.all('SELECT * FROM app_installations ORDER BY installation_id'),
      grants: archived.db.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      useGenerations: archived.db.all('SELECT * FROM dl_data_use_generations ORDER BY use_kind'),
      deletionGenerations: archived.db.all('SELECT * FROM dl_deletion_generations ORDER BY target_type,target_key'),
      tombstones: archived.db.all('SELECT * FROM dl_deletion_tombstones ORDER BY tombstone_id'),
      heads: archived.db.all('SELECT * FROM se_conversation_heads ORDER BY native_session_id'),
      sources: archived.db.all('SELECT * FROM se_sources ORDER BY source_id'),
      metadata: archived.db.all('SELECT * FROM sl_schema_metadata'),
    });
    expect(conversationCaptureLogicalIssue(archived.db)).toBeNull();
    const before = relevantSnapshot();
    const reconcile = () =>
      reconcileRestoredDatabase({
        staging: archived.db,
        current: security,
        installationId: 'current-installation',
        controlCenterPort: 43119,
        now: 10,
      });
    if (matched) {
      expect(reconcile).toThrow('Conversation capture generation exhausted during restore');
      expect(relevantSnapshot()).toEqual(before);
    } else {
      expect(reconcile()).toMatchObject({ outcome: 'merged' });
      expect(archived.db.get("SELECT generation,active_source_id FROM se_conversation_heads WHERE native_session_id='session-normal'")).toEqual({
        generation: 1,
        active_source_id: null,
      });
    }
    expect(archived.db.get("SELECT generation,active_source_id FROM se_conversation_heads WHERE native_session_id='session-max'")).toEqual({
      generation: Number.MAX_SAFE_INTEGER,
      active_source_id: 'source-max',
    });
    expect(conversationCaptureLogicalIssue(archived.db)).toBeNull();
    expect(archived.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}
