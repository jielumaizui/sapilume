import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteSourceEvidencePortableExportRepository } from './source-evidence-portable-export-repository.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('SourceEvidence portable export snapshot port', () => {
  it.skipIf(process.platform !== 'win32')('orders source records by JSON tuples while retaining raw origin-fact order', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-source-key-order.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    const keys = ['a', 'a0', 'a"', 'a\\', 'a\n', 'a\t', 'a😀', 'a𐀀'];
    database.transaction(() => {
      for (const key of keys) {
        database.run(
          `INSERT INTO se_sources (
             source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms
           ) VALUES (?, 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
          key,
          Buffer.from(key),
        );
        const payload = Buffer.from(key);
        database.run('INSERT INTO se_content_objects VALUES (?, ?, ?, ?, 1, NULL)', key, sha256(payload), payload.length, payload);
      }
    });
    const subject = new SqliteSourceEvidencePortableExportRepository(database);
    expect([...subject.sources()].map((row) => row.sourceId)).toEqual(
      [...keys].sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonScj1([a])), Buffer.from(canonicalJsonScj1([b])))),
    );
    expect([...subject.originFacts()].map((row) => row.sourceId)).toEqual([...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    const recordOrder = [...keys].sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonScj1([a])), Buffer.from(canonicalJsonScj1([b]))));
    const pinOrder = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    expect(pinOrder).not.toEqual(recordOrder);
    expect([...subject.contentMetadata('record')].map((row) => row.contentId)).toEqual(recordOrder);
    expect([...subject.contentMetadata('key')].map((row) => row.contentId)).toEqual(pinOrder);
  });

  it('keeps a newly admitted Source portable before its first revision arrives', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-source-without-revision.db'));
    runMigrations(database, defaultMigrationsDir);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO se_sources (
        source_id, user_id, source_kind, stable_origin_key,
        source_generation, lifecycle_state, created_at_ms
      ) VALUES ('source-1', 'user-1', 'FILE', X'01', 1, 'ACTIVE', 1);
    `);

    expect([...new SqliteSourceEvidencePortableExportRepository(database).originFacts()]).toEqual([
      expect.objectContaining({
        sourceId: 'source-1',
        liveRevisionCount: 0,
        historyBackfillRevisionCount: 0,
        evidenceCount: 0,
        matchingHistoryStreamCount: 0,
      }),
    ]);
  });

  it('streams only portable canonical records while retaining raw provenance only for the coordinator', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-source-evidence.db'));
    runMigrations(database, defaultMigrationsDir);
    const payload = Buffer.from('portable source body', 'utf8');
    const digest = sha256(payload);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 2);
      INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 2);
      INSERT INTO se_sources (
        source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
        connector_installation_id, native_session_id, source_generation, lifecycle_state, created_at_ms
      ) VALUES
        ('agent-source', 'user-1', 'AGENT_CONVERSATION', X'0102', 'agent-1', 'installation-1', 'native-1', 1, 'ACTIVE', 3),
        ('file-source', 'user-1', 'FILE', X'03', NULL, NULL, NULL, 2, 'CONTENT_REMOVED', 4);
      INSERT INTO se_source_folders VALUES ('folder-1', NULL, 'Portable', 1, 5, 6);
      INSERT INTO se_source_organizations VALUES
        ('agent-source', 'Agent conversation', 'folder-1', '/private/agent', 1, 7),
        ('file-source', 'File source', NULL, '/private/file', 2, 8);
      INSERT INTO se_content_objects VALUES ('content-1', '${digest}', ${payload.length}, X'${payload.toString('hex')}', 9, NULL);
      INSERT INTO se_source_revisions (
        source_revision_id, source_id, parent_source_revision_id, revision_seq, revision_kind, completeness,
        content_id, cwd_hint, native_turn_id, permission_generation_observed, deletion_generation_observed,
        occurred_at_ms, captured_at_ms, committed_at_ms, origin
      ) VALUES
        ('revision-agent', 'agent-source', NULL, 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE',
         'content-1', '/private/cwd', 'native-turn-1', 4, 5, 10, 11, 12, 'LIVE'),
        ('revision-file', 'file-source', NULL, 1, 'FILE_IMPORTED', 'PARTIAL',
         NULL, '/private/file', NULL, 6, 7, NULL, 13, 14, 'LIVE');
      INSERT INTO se_source_representations VALUES (
        'representation-1', 'revision-file', 'text', 1, 0,
        '${'b'.repeat(64)}', 'content-1', '${digest}', '[]', 15
      );
      INSERT INTO se_evidence (
        evidence_id, source_revision_id, role, fragment_ordinal,
        agent_registration_id, created_at_ms
      ) VALUES
        ('evidence-agent', 'revision-agent', 'USER', 0, 'agent-1', 16),
        ('evidence-file', 'revision-file', 'DOCUMENT', 0, NULL, 17);
      INSERT INTO se_evidence_spans VALUES ('span-agent', 'evidence-agent', 0, 5, '${'c'.repeat(64)}', 1, 1, 18);
    `);
    const subject = new SqliteSourceEvidencePortableExportRepository(database);

    expect([...subject.originFacts()]).toEqual([
      expect.objectContaining({
        sourceId: 'agent-source',
        sourceKind: 'AGENT_CONVERSATION',
        sourceGeneration: 1,
        stableOriginKey: Buffer.from([1, 2]),
        originAgentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'native-1',
        liveRevisionCount: 1,
        historyBackfillRevisionCount: 0,
        evidenceCount: 1,
        matchingOriginAgentEvidenceCount: 1,
        nonNullEvidenceAgentCount: 1,
        matchingHistoryStreamCount: 0,
        matchingHistorySurface: null,
        matchingHistoryReaderVersion: null,
      }),
      expect.objectContaining({
        sourceId: 'file-source',
        sourceKind: 'FILE',
        stableOriginKey: Buffer.from([3]),
        sourceGeneration: 2,
        originAgentRegistrationId: null,
        connectorInstallationId: null,
        nativeSessionId: null,
        liveRevisionCount: 1,
        evidenceCount: 1,
        matchingOriginAgentEvidenceCount: 0,
        nonNullEvidenceAgentCount: 0,
      }),
    ]);
    expect([...subject.sources()]).toEqual([
      {
        sourceId: 'agent-source',
        userId: 'user-1',
        sourceKind: 'AGENT_CONVERSATION',
        sourceGeneration: 1,
        lifecycleState: 'ACTIVE',
        createdAtMs: 3,
      },
      {
        sourceId: 'file-source',
        userId: 'user-1',
        sourceKind: 'FILE',
        sourceGeneration: 2,
        lifecycleState: 'CONTENT_REMOVED',
        createdAtMs: 4,
      },
    ]);
    expect([...subject.sources()][0]).not.toHaveProperty('stableOriginKey');
    expect([...subject.revisions()]).toEqual([
      expect.objectContaining({
        sourceRevisionId: 'revision-agent',
        contentId: 'content-1',
        deletionGenerationObserved: 5,
      }),
      expect.objectContaining({ sourceRevisionId: 'revision-file', contentId: null, deletionGenerationObserved: 7 }),
    ]);
    expect([...subject.representations()]).toEqual([
      expect.objectContaining({
        representationId: 'representation-1',
        outputContentId: 'content-1',
        warningsJsonUtf8: '[]',
      }),
    ]);
    expect([...subject.evidence()]).toEqual([
      {
        evidenceId: 'evidence-agent',
        sourceRevisionId: 'revision-agent',
        sourceId: 'agent-source',
        role: 'USER',
        fragmentOrdinal: 0,
        createdAtMs: 16,
      },
      {
        evidenceId: 'evidence-file',
        sourceRevisionId: 'revision-file',
        sourceId: 'file-source',
        role: 'DOCUMENT',
        fragmentOrdinal: 0,
        createdAtMs: 17,
      },
    ]);
    expect([...subject.evidenceSpans()]).toEqual([expect.objectContaining({ evidenceSpanId: 'span-agent', lineStart: 1, lineEnd: 1 })]);
    expect([...subject.contentMetadata('record')]).toEqual([
      {
        contentId: 'content-1',
        sha256: digest,
        byteLength: payload.length,
        createdAtMs: 9,
        removedAtMs: null,
        hasPayload: true,
      },
    ]);
    expect(Buffer.concat([...subject.contentPayloadChunks('content-1', payload.length)!])).toEqual(payload);
    expect([...subject.folders()]).toEqual([expect.objectContaining({ folderId: 'folder-1', displayName: 'Portable' })]);
    expect([...subject.organizations()]).toEqual([
      {
        sourceId: 'agent-source',
        displayName: 'Agent conversation',
        folderId: 'folder-1',
        organizationRevision: 1,
        updatedAtMs: 7,
      },
      { sourceId: 'file-source', displayName: 'File source', folderId: null, organizationRevision: 2, updatedAtMs: 8 },
    ]);
  });

  it('fails closed if a content stream request no longer matches snapshot byte metadata', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-source-content-mismatch.db'));
    runMigrations(database, defaultMigrationsDir);
    database.exec(`
      INSERT INTO se_content_objects VALUES ('content-1', '${'a'.repeat(64)}', 3, X'626164', 1, NULL);
    `);
    const subject = new SqliteSourceEvidencePortableExportRepository(database);
    expect(() => subject.contentPayloadChunks('content-1', 4)).toThrow(SourceEvidenceStateCorrupt);
  });

  it('aggregates history provenance once and preserves the prior binary-first stream selection', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-source-history-aggregate.db'));
    runMigrations(database, defaultMigrationsDir);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
      INSERT INTO se_sources (
        source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
        connector_installation_id, native_session_id, source_generation, lifecycle_state, created_at_ms
      ) VALUES ('source-1', 'user-1', 'AGENT_CONVERSATION', X'01', 'agent-1', 'installation-1', 'native-1', 1, 'ACTIVE', 1);
      INSERT INTO se_source_revisions (
        source_revision_id, source_id, parent_source_revision_id, revision_seq, revision_kind, completeness,
        content_id, cwd_hint, native_turn_id, permission_generation_observed, deletion_generation_observed,
        occurred_at_ms, captured_at_ms, committed_at_ms, origin
      ) VALUES ('revision-1', 'source-1', NULL, 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE', NULL, 'cwd', 'turn', 1, 1, NULL, 1, 1, 'HISTORY_BACKFILL');
      INSERT INTO se_evidence (
        evidence_id, source_revision_id, role, fragment_ordinal,
        agent_registration_id, created_at_ms
      ) VALUES ('evidence-1', 'revision-1', 'USER', 0, 'agent-1', 1);
      INSERT INTO se_conversation_history_streams (
        history_stream_id, user_id, agent_registration_id, connector_installation_id,
        surface_id, native_session_id, reader_id, reader_version, cursor_json, state,
        created_at_ms, updated_at_ms, discovery_generation
      ) VALUES
        ('stream-b', 'user-1', 'agent-1', 'installation-1', 'surface-b', 'native-1', 'reader', 2, NULL, 'COMPLETED', 1, 1, 1),
        ('stream-a', 'user-1', 'agent-1', 'installation-1', 'surface-a', 'native-1', 'reader', 1, NULL, 'COMPLETED', 1, 1, 1);
    `);
    expect([...new SqliteSourceEvidencePortableExportRepository(database).originFacts()]).toEqual([
      expect.objectContaining({
        sourceId: 'source-1',
        liveRevisionCount: 0,
        historyBackfillRevisionCount: 1,
        evidenceCount: 1,
        matchingOriginAgentEvidenceCount: 1,
        nonNullEvidenceAgentCount: 1,
        matchingHistoryStreamCount: 2,
        matchingHistorySurface: 'surface-a',
        matchingHistoryReaderVersion: 1,
      }),
    ]);
  });
});
