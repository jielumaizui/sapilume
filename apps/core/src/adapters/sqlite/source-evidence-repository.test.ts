import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteConnectorTurnRepository } from './connector-turn-repository.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';
import { SqliteUserControlRepository } from './user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { UserControl } from '../../modules/user-control/user-control.js';

describe('SqliteSourceEvidenceRepository', () => {
  let dir: string;
  let db: SqliteDatabase;
  let repository: SqliteSourceEvidenceRepository;
  let turns: ConnectorTurns;
  let registrationId: string;
  let projectId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-se-repository-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    repository = new SqliteSourceEvidenceRepository(db);
    turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
    projectId = userControl.createProject('Alpha').projectId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function beginTurn(nativeTurnId = 'native-turn-1') {
    return turns.begin({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      agentSessionGeneration: 1,
      projectId,
      projectResolution: 'EXACT',
      capturePermissionGeneration: 1,
      contextPermissionGeneration: null,
      deletionGenerationObserved: 0,
    });
  }

  function sourceKey(turn: ReturnType<typeof beginTurn>): string {
    return [
      turn.turnId,
      registrationId,
      'installation-1',
      'session-1',
      turn.nativeTurnId,
      projectId,
    ].join('\u0000');
  }

  function insertSource(turn: ReturnType<typeof beginTurn>) {
    return repository.insertConversationSource({
      sourceKey: sourceKey(turn),
      turnId: turn.turnId,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: turn.nativeTurnId,
      projectId,
      projectStatus: 'RESOLVED',
      sourceGeneration: 1,
    });
  }

  function sha256(payload: string): string {
    return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
  }

  it('inserts and finds a conversation source by its lineage key', () => {
    const turn = beginTurn();
    const created = insertSource(turn);

    expect(created).toMatchObject({
      sourceKind: 'AGENT_CONVERSATION',
      sourceKey: sourceKey(turn),
      projectId,
      projectStatus: 'RESOLVED',
      sourceGeneration: 1,
      turnId: turn.turnId,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: turn.nativeTurnId,
    });
    expect(repository.findConversationSource(sourceKey(turn))).toEqual(created);
    expect(repository.findConversationSource('absent-key')).toBeNull();
  });

  it('round-trips revision, evidence and span rows through the adapter', () => {
    const turn = beginTurn();
    const source = insertSource(turn);
    const payload = 'adapter 正文 🧠';
    const contentId = repository.insertContentObject(sha256(payload), payload);
    const revision = repository.insertRevision({
      sourceId: source.sourceId,
      parentSourceRevisionId: null,
      revisionSeq: 1,
      projectId,
      revisionKind: 'USER_PROMPT_SUBMITTED',
      turnId: turn.turnId,
      eventIdentityKey: 'event:1',
      acceptanceSeq: 1,
      nativeTurnId: turn.nativeTurnId,
      stopCycle: null,
      stopHookActive: null,
      contentId,
      agentSessionGeneration: 1,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 10,
      receivedAtMs: 20,
    });

    expect(revision).toMatchObject({
      sourceId: source.sourceId,
      parentSourceRevisionId: null,
      revisionSeq: 1,
      projectId,
      revisionKind: 'USER_PROMPT_SUBMITTED',
      completeness: 'COMPLETE',
      stopCycle: null,
      stopHookActive: null,
    });
    expect(repository.findRevisionByIdentity('event:1')).toEqual(revision);
    expect(repository.findRevisionById(revision.sourceRevisionId)).toEqual(revision);
    expect(repository.findLatestRevision(source.sourceId)).toEqual(revision);
    expect(repository.hasUserFragment(source.sourceId)).toBe(true);

    const evidence = repository.insertEvidence({
      sourceRevisionId: revision.sourceRevisionId,
      role: 'USER',
      fragmentOrdinal: 1,
      projectId,
      agentRegistrationId: registrationId,
    });
    expect(repository.findEvidenceByRevision(revision.sourceRevisionId)).toEqual(evidence);

    const span = repository.insertEvidenceSpan({
      evidenceId: evidence.evidenceId,
      startUtf8Byte: 0,
      endUtf8Byte: Buffer.byteLength(payload, 'utf8'),
      quoteSha256: sha256(payload),
      lineStart: 1,
      lineEnd: 1,
    });
    expect(span).toMatchObject({
      evidenceId: evidence.evidenceId,
      startUtf8Byte: 0,
      endUtf8Byte: Buffer.byteLength(payload, 'utf8'),
      quoteSha256: sha256(payload),
    });
    expect(repository.findSpansByEvidence(evidence.evidenceId)).toEqual([span]);
  });

  it('decodes legacy revisions whose modern generations are absent', () => {
    const source = repository.insertConversationSource({
      sourceKey: [registrationId, 'session-legacy'].join('\u0000'),
      turnId: null,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'legacy-unscoped',
      nativeSessionId: 'session-legacy',
      nativeTurnId: null,
      projectId: null,
      projectStatus: 'LEGACY_PROJECT_UNRESOLVED',
      sourceGeneration: 1,
    });
    const contentId = repository.insertContentObject(sha256('legacy'), 'legacy');
    const revision = repository.insertRevision({
      sourceId: source.sourceId,
      parentSourceRevisionId: null,
      revisionSeq: 1,
      projectId: null,
      revisionKind: 'USER_PROMPT_SUBMITTED',
      turnId: null,
      eventIdentityKey: 'legacy:1',
      acceptanceSeq: 1,
      nativeTurnId: 'native-turn-legacy',
      stopCycle: null,
      stopHookActive: null,
      contentId,
      agentSessionGeneration: null,
      permissionGeneration: null,
      deletionGenerationObserved: null,
      occurredAtMs: null,
      capturedAtMs: null,
      receivedAtMs: 100,
    });

    expect(repository.findRevisionByIdentity('legacy:1')).toEqual(revision);
    expect(revision).toMatchObject({
      projectId: null,
      agentSessionGeneration: null,
      permissionGeneration: null,
      deletionGenerationObserved: null,
      capturedAtMs: null,
    });
  });

  it('deletes a source tree with its evidence, spans and aliases while preserving shared content', () => {
    const firstTurn = beginTurn('native-turn-1');
    const secondTurn = beginTurn('native-turn-2');
    const first = insertSource(firstTurn);
    const second = insertSource(secondTurn);
    const payload = 'shared payload';
    const contentId = repository.insertContentObject(sha256(payload), payload);
    for (const [index, source] of [first, second].entries()) {
      const revision = repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: null,
        revisionSeq: 1,
        projectId,
        revisionKind: 'USER_PROMPT_SUBMITTED',
        turnId: source.turnId,
        eventIdentityKey: `event:${index}`,
        acceptanceSeq: 1,
        nativeTurnId: source.nativeTurnId as string,
        stopCycle: null,
        stopHookActive: null,
        contentId,
        agentSessionGeneration: 1,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        occurredAtMs: null,
        capturedAtMs: 10,
        receivedAtMs: 20,
      });
      const evidence = repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: 'USER',
        fragmentOrdinal: 1,
        projectId,
        agentRegistrationId: registrationId,
      });
      repository.insertEvidenceSpan({
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: Buffer.byteLength(payload, 'utf8'),
        quoteSha256: sha256(payload),
        lineStart: 1,
        lineEnd: 1,
      });
    }
    db.run(
      `INSERT INTO se_source_aliases (alias_id, source_id, alias_key, legacy_source_id, created_at_ms)
       VALUES ('alias-1', ?, 'legacy-key', 'legacy-source', 1)`,
      first.sourceId,
    );

    repository.deleteSourcesByKeyUpToGeneration(sourceKey(firstTurn), 1);

    expect(repository.findConversationSource(sourceKey(firstTurn))).toBeNull();
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence_spans')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_aliases')?.n).toBe(0);
    // The second source still references the shared content object.
    expect(repository.readContentObject(contentId)).not.toBeNull();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);

    repository.deleteSourcesByKeyUpToGeneration(sourceKey(secondTurn), 1);
    expect(repository.readContentObject(contentId)).toBeNull();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('legacy deletion only removes turn-less legacy sources', () => {
    const turn = beginTurn();
    insertSource(turn);
    const contentId = repository.insertContentObject(sha256('legacy body'), 'legacy body');
    db.run(
      `INSERT INTO se_sources
         (source_id, source_kind, source_key, project_id, project_status,
          source_generation, created_at_ms)
       VALUES ('source-legacy', 'AGENT_CONVERSATION', ?, NULL,
               'LEGACY_PROJECT_UNRESOLVED', 1, 1)`,
      [registrationId, 'session-legacy'].join('\u0000'),
    );
    db.run(
      `INSERT INTO se_conversation_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, created_at_ms)
       VALUES ('source-legacy', NULL, ?, 'legacy-unscoped', 'session-legacy', NULL, 1)`,
      registrationId,
    );
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, parent_source_revision_id, revision_seq,
          project_id, revision_kind, completeness, turn_id, event_identity_key,
          acceptance_seq, native_turn_id, stop_cycle, stop_hook_active, content_id,
          agent_session_generation, permission_generation, deletion_generation_observed,
          occurred_at_ms, captured_at_ms, received_at_ms, committed_at_ms)
       VALUES ('revision-legacy', 'source-legacy', NULL, 1, NULL,
               'USER_PROMPT_SUBMITTED', 'COMPLETE', NULL, 'legacy:1', 1,
               'native-turn-legacy', NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, 100, 101)`,
      contentId,
    );

    repository.deleteLegacySourcesUpToGeneration(registrationId, 'session-legacy', 1);

    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM se_sources WHERE source_id = 'source-legacy'",
      )?.n,
    ).toBe(0);
    // The modern turn-scoped source with the same agent survives untouched.
    expect(repository.findConversationSource(sourceKey(turn))).not.toBeNull();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
