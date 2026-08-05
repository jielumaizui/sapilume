import { randomUUID } from 'node:crypto';
import {
  SourceRecordSchema,
  SourceRevisionRecordSchema,
  type SourceRecord,
  type SourceRevisionRecord,
} from '../../modules/source-evidence/source-evidence-contract.js';
import {
  SourceEvidenceStateCorrupt,
  type SourceEvidenceRepository,
} from '../../modules/source-evidence/source-evidence.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import type { ConversationIdentity } from '../../modules/connector-turn/connector-turn-contract.js';

interface SourceRow {
  source_id: string;
  turn_id: string | null;
  agent_registration_id: string;
  connector_installation_id: string;
  native_session_id: string;
  native_turn_id: string | null;
  project_id: string | null;
  source_generation: number;
}

interface RevisionRow {
  source_revision_id: string;
  source_id: string;
  turn_id: string | null;
  event_identity_key: string;
  acceptance_seq: number;
  revision_seq: number;
  event_kind: string;
  role: string;
  native_turn_id: string;
  stop_cycle: number | null;
  stop_hook_active: number | null;
  content_id: string;
  agent_session_generation: number | null;
  permission_generation: number | null;
  deletion_generation_observed: number | null;
  occurred_at_ms: number | null;
  captured_at_ms: number | null;
  received_at_ms: number;
}

/** SQLite adapter for SourceEvidence; it only touches se_* tables. */
export class SqliteSourceEvidenceRepository implements SourceEvidenceRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  findSource(identity: ConversationIdentity): SourceRecord | null {
    const row = this.db.get<SourceRow>(
      `SELECT source_id, turn_id, agent_registration_id, connector_installation_id,
              native_session_id, native_turn_id, project_id, source_generation
       FROM se_sources
       WHERE turn_id = ? AND agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ? AND project_id = ?
         AND provenance_scope = 'SCOPED'
       ORDER BY source_generation DESC LIMIT 1`,
      identity.turnId,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
      identity.projectId,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = SourceRecordSchema.safeParse({
      sourceId: row.source_id,
      turnId: row.turn_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      nativeSessionId: row.native_session_id,
      nativeTurnId: row.native_turn_id,
      projectId: row.project_id,
      sourceGeneration: row.source_generation,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  insertSource(identity: ConversationIdentity, sourceGeneration: number): SourceRecord {
    const sourceId = randomUUID();
    this.db.run(
      `INSERT INTO se_sources (
         source_id, turn_id, agent_registration_id, connector_installation_id,
         native_session_id, native_turn_id, project_id, source_generation,
         provenance_scope, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SCOPED', ?)`,
      sourceId,
      identity.turnId,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
      identity.projectId,
      sourceGeneration,
      Date.now(),
    );
    const created = this.findSource(identity);
    if (created === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
  }

  hasUserFragment(sourceId: string): boolean {
    return (
      this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM se_source_revisions
         WHERE source_id = ? AND role = 'user' LIMIT 1`,
        sourceId,
      ) !== undefined
    );
  }

  findContentObjectByHash(sha256: string): { contentId: string } | null {
    const row = this.db.get<{ content_id: string }>(
      'SELECT content_id FROM se_content_objects WHERE sha256 = ?',
      sha256,
    );
    return row === undefined ? null : { contentId: row.content_id };
  }

  insertContentObject(sha256: string, payload: string): string {
    const contentId = randomUUID();
    this.db.run(
      'INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms) VALUES (?, ?, ?, ?)',
      contentId,
      sha256,
      payload,
      Date.now(),
    );
    return contentId;
  }

  findRevisionByIdentity(eventIdentityKey: string): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `SELECT source_revision_id, source_id, turn_id, event_identity_key,
              acceptance_seq, revision_seq, event_kind, role, native_turn_id,
              stop_cycle, stop_hook_active, content_id, agent_session_generation,
              permission_generation, deletion_generation_observed,
              occurred_at_ms, captured_at_ms, received_at_ms
       FROM se_source_revisions WHERE event_identity_key = ?`,
      eventIdentityKey,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  findStopRevisionByCycle(sourceId: string, stopCycle: number): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `SELECT source_revision_id, source_id, turn_id, event_identity_key,
              acceptance_seq, revision_seq, event_kind, role, native_turn_id,
              stop_cycle, stop_hook_active, content_id, agent_session_generation,
              permission_generation, deletion_generation_observed,
              occurred_at_ms, captured_at_ms, received_at_ms
       FROM se_source_revisions
       WHERE source_id = ? AND event_kind = 'ASSISTANT_STOP_OBSERVED' AND stop_cycle = ?`,
      sourceId,
      stopCycle,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  insertRevision(input: {
    sourceId: string;
    turnId: string;
    eventIdentityKey: string;
    acceptanceSeq: number;
    revisionSeq: number;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    role: 'user' | 'assistant';
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
    agentSessionGeneration: number;
    permissionGeneration: number;
    deletionGenerationObserved: number;
    occurredAtMs: number | null;
    capturedAtMs: number;
    receivedAtMs: number;
  }): SourceRevisionRecord {
    const sourceRevisionId = randomUUID();
    this.db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, turn_id, event_identity_key,
          acceptance_seq, revision_seq, event_kind, role, native_turn_id,
          stop_cycle, stop_hook_active, content_id, agent_session_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, committed_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sourceRevisionId,
      input.sourceId,
      input.turnId,
      input.eventIdentityKey,
      input.acceptanceSeq,
      input.revisionSeq,
      input.eventKind,
      input.role,
      input.nativeTurnId,
      input.stopCycle,
      input.stopHookActive === null ? null : input.stopHookActive ? 1 : 0,
      input.contentId,
      input.agentSessionGeneration,
      input.permissionGeneration,
      input.deletionGenerationObserved,
      input.occurredAtMs,
      input.capturedAtMs,
      input.receivedAtMs,
      Date.now(),
    );
    const row = this.db.get<RevisionRow>(
      `SELECT source_revision_id, source_id, turn_id, event_identity_key,
              acceptance_seq, revision_seq, event_kind, role, native_turn_id,
              stop_cycle, stop_hook_active, content_id, agent_session_generation,
              permission_generation, deletion_generation_observed,
              occurred_at_ms, captured_at_ms, received_at_ms
       FROM se_source_revisions WHERE source_revision_id = ?`,
      sourceRevisionId,
    );
    if (row === undefined) {
      throw new SourceEvidenceStateCorrupt();
    }
    return this.toRevision(row);
  }

  readContentObject(contentId: string): { sha256: string; payload: string } | null {
    const row = this.db.get<{ sha256: string; payload: string }>(
      'SELECT sha256, payload FROM se_content_objects WHERE content_id = ?',
      contentId,
    );
    return row ?? null;
  }

  deleteSourcesUpToGeneration(
    identity: ConversationIdentity,
    maxSourceGeneration: number,
  ): void {
    this.deleteSourceRows(
      `SELECT source_id FROM se_sources
       WHERE turn_id = ? AND agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ? AND project_id = ?
         AND source_generation <= ?`,
      [
        identity.turnId,
        identity.agentRegistrationId,
        identity.connectorInstallationId,
        identity.nativeSessionId,
        identity.nativeTurnId,
        identity.projectId,
        maxSourceGeneration,
      ],
    );
  }

  deleteLegacySourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void {
    this.deleteSourceRows(
      `SELECT source_id FROM se_sources
       WHERE provenance_scope = 'LEGACY_UNSCOPED'
         AND agent_registration_id = ? AND native_session_id = ?
         AND source_generation <= ?`,
      [agentRegistrationId, nativeSessionId, maxSourceGeneration],
    );
  }

  private deleteSourceRows(sql: string, parameters: readonly SqliteValue[]): void {
    const sources = this.db.all<{ source_id: string }>(sql, ...parameters);
    for (const source of sources) {
      const contents = this.db.all<{ content_id: string }>(
        'SELECT DISTINCT content_id FROM se_source_revisions WHERE source_id = ?',
        source.source_id,
      );
      this.db.run('DELETE FROM se_source_revisions WHERE source_id = ?', source.source_id);
      for (const content of contents) {
        const stillUsed = this.db.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM se_source_revisions WHERE content_id = ?',
          content.content_id,
        );
        if ((stillUsed?.n ?? 0) === 0) {
          this.db.run('DELETE FROM se_content_objects WHERE content_id = ?', content.content_id);
        }
      }
      this.db.run('DELETE FROM se_sources WHERE source_id = ?', source.source_id);
    }
  }

  private toRevision(row: RevisionRow): SourceRevisionRecord {
    const parsed = SourceRevisionRecordSchema.safeParse({
      sourceRevisionId: row.source_revision_id,
      sourceId: row.source_id,
      turnId: row.turn_id,
      eventIdentityKey: row.event_identity_key,
      acceptanceSeq: row.acceptance_seq,
      revisionSeq: row.revision_seq,
      eventKind: row.event_kind,
      role: row.role,
      nativeTurnId: row.native_turn_id,
      stopCycle: row.stop_cycle,
      stopHookActive:
        row.stop_hook_active === null
          ? null
          : row.stop_hook_active === 1
            ? true
            : row.stop_hook_active === 0
              ? false
              : row.stop_hook_active,
      contentId: row.content_id,
      agentSessionGeneration: row.agent_session_generation,
      permissionGeneration: row.permission_generation,
      deletionGenerationObserved: row.deletion_generation_observed,
      occurredAtMs: row.occurred_at_ms,
      capturedAtMs: row.captured_at_ms,
      receivedAtMs: row.received_at_ms,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }
}
