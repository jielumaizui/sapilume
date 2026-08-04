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
import type { SqliteDatabase } from './database.js';

interface SourceRow {
  source_id: string;
  agent_registration_id: string;
  native_session_id: string;
  source_generation: number;
}

/** SQLite adapter for SourceEvidence; it only touches se_* tables. */
export class SqliteSourceEvidenceRepository implements SourceEvidenceRepository {
  constructor(private readonly db: SqliteDatabase) {}

  findSource(agentRegistrationId: string, nativeSessionId: string): SourceRecord | null {
    const row = this.db.get<SourceRow>(
      `SELECT source_id, agent_registration_id, native_session_id, source_generation
       FROM se_sources
       WHERE agent_registration_id = ? AND native_session_id = ?
       ORDER BY source_generation DESC LIMIT 1`,
      agentRegistrationId,
      nativeSessionId,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = SourceRecordSchema.safeParse({
      sourceId: row.source_id,
      agentRegistrationId: row.agent_registration_id,
      nativeSessionId: row.native_session_id,
      sourceGeneration: row.source_generation,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  insertSource(
    agentRegistrationId: string,
    nativeSessionId: string,
    sourceGeneration: number,
  ): SourceRecord {
    const sourceId = randomUUID();
    this.db.run(
      `INSERT INTO se_sources (source_id, agent_registration_id, native_session_id, source_generation, created_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      sourceId,
      agentRegistrationId,
      nativeSessionId,
      sourceGeneration,
      Date.now(),
    );
    const created = this.findSource(agentRegistrationId, nativeSessionId);
    if (created === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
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

  nextRevisionSeq(sourceId: string): number {
    const row = this.db.get<{ maxSeq: number | null }>(
      'SELECT MAX(revision_seq) AS maxSeq FROM se_source_revisions WHERE source_id = ?',
      sourceId,
    );
    return (row?.maxSeq ?? 0) + 1;
  }

  insertRevision(input: {
    sourceId: string;
    revisionSeq: number;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    role: 'user' | 'assistant';
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
  }): SourceRevisionRecord {
    const sourceRevisionId = randomUUID();
    this.db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, event_kind, role, native_turn_id, stop_cycle, stop_hook_active, content_id, committed_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sourceRevisionId,
      input.sourceId,
      input.revisionSeq,
      input.eventKind,
      input.role,
      input.nativeTurnId,
      input.stopCycle,
      input.stopHookActive === null ? null : input.stopHookActive ? 1 : 0,
      input.contentId,
      Date.now(),
    );
    const row = this.db.get<{ source_revision_id: string }>(
      'SELECT source_revision_id FROM se_source_revisions WHERE source_revision_id = ?',
      sourceRevisionId,
    );
    if (row === undefined) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      sourceRevisionId,
      sourceId: input.sourceId,
      revisionSeq: input.revisionSeq,
      eventKind: input.eventKind,
      role: input.role,
      nativeTurnId: input.nativeTurnId,
      stopCycle: input.stopCycle,
      contentId: input.contentId,
    };
  }

  readPayload(contentId: string): string | null {
    const row = this.db.get<{ payload: string }>(
      'SELECT payload FROM se_content_objects WHERE content_id = ?',
      contentId,
    );
    return row?.payload ?? null;
  }

  deleteSourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void {
    const sources = this.db.all<{ source_id: string }>(
      `SELECT source_id FROM se_sources
       WHERE agent_registration_id = ? AND native_session_id = ? AND source_generation <= ?`,
      agentRegistrationId,
      nativeSessionId,
      maxSourceGeneration,
    );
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
}
