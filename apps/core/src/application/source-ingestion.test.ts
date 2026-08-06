import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConnectorTurnRepository } from '../adapters/sqlite/connector-turn-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ConnectorTurns } from '../modules/connector-turn/connector-turn.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { CaptureConversationCommand } from '../modules/source-evidence/source-evidence-contract.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { SourceIngestion } from './source-ingestion.js';

const TEST_DELETION_RETRY_POLICY = { maxAttempts: 5, delayMs: () => 1 } as const;

describe('source ingestion: accepted conversation events become exact evidence', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let ingestion: SourceIngestion;
  let turns: ConnectorTurns;
  let registrationId: string;
  let projectId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-source-ingestion-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    ingestion = new SourceIngestion(sourceEvidence);
    turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
    dataLifecycle.attachLifecycle([sourceEvidence], sourceEvidence, TEST_DELETION_RETRY_POLICY);
    registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
    projectId = userControl.createProject('Alpha').projectId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function beginTurn(nativeTurnId = 'native-turn-1', project = projectId) {
    return turns.begin({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      agentSessionGeneration: 1,
      projectId: project,
      projectResolution: 'EXACT',
      capturePermissionGeneration: 1,
      contextPermissionGeneration: null,
      deletionGenerationObserved: 0,
    });
  }

  function sha256(payload: string): string {
    return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
  }

  function command(
    turn: ReturnType<typeof beginTurn>,
    overrides: Partial<CaptureConversationCommand> = {},
  ): CaptureConversationCommand {
    const payload = overrides.payload ?? 'hello 世界';
    return {
      turnId: turn.turnId,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: turn.nativeTurnId,
      projectId,
      eventIdentityKey: `event:${turn.turnId}:prompt`,
      acceptanceSeq: 1,
      agentSessionGeneration: 1,
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload,
      payloadSha256: sha256(payload),
      stopCycle: null,
      stopHookActive: null,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 10,
      receivedAtMs: 20,
      ...overrides,
    };
  }

  function stopCommand(
    turn: ReturnType<typeof beginTurn>,
    overrides: Partial<CaptureConversationCommand> = {},
  ): CaptureConversationCommand {
    const payload = overrides.payload ?? 'assistant answer';
    return command(turn, {
      eventIdentityKey: `event:${turn.turnId}:stop:${overrides.stopCycle ?? 1}`,
      acceptanceSeq: 2,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload,
      payloadSha256: sha256(payload),
      stopCycle: 1,
      stopHookActive: false,
      ...overrides,
    });
  }

  it('captures a prompt as Project-safe SourceRevision, USER Evidence and a canonical span', () => {
    const turn = beginTurn();
    const payload = 'remember this 决定';
    const result = ingestion.captureAcceptedConversationEvent(command(turn, { payload }));

    expect(result.outcome).toBe('COMMITTED');
    expect(
      db.get<{ source_kind: string; project_id: string; project_status: string }>(
        `SELECT source_kind, project_id, project_status FROM se_sources
         WHERE source_key = ?`,
        [
          turn.turnId,
          registrationId,
          'installation-1',
          'session-1',
          turn.nativeTurnId,
          projectId,
        ].join('\u0000'),
      ),
    ).toEqual({
      source_kind: 'AGENT_CONVERSATION',
      project_id: projectId,
      project_status: 'RESOLVED',
    });
    expect(
      db.get<{ revision_kind: string; project_id: string; completeness: string }>(
        'SELECT revision_kind, project_id, completeness FROM se_source_revisions WHERE source_revision_id = ?',
        result.sourceRevisionId,
      ),
    ).toEqual({
      revision_kind: 'USER_PROMPT_SUBMITTED',
      project_id: projectId,
      completeness: 'COMPLETE',
    });
    expect(
      db.get<{ role: string; fragment_ordinal: number; project_id: string }>(
        'SELECT role, fragment_ordinal, project_id FROM se_evidence WHERE evidence_id = ?',
        result.evidenceId,
      ),
    ).toEqual({ role: 'USER', fragment_ordinal: 1, project_id: projectId });
    expect(
      db.get<{ start: number; end: number; quote: string }>(
        `SELECT start_utf8_byte AS start, end_utf8_byte AS end, quote_sha256 AS quote
         FROM se_evidence_spans WHERE evidence_span_id = ?`,
        result.evidenceSpanId,
      ),
    ).toEqual({
      start: 0,
      end: Buffer.byteLength(payload, 'utf8'),
      quote: sha256(payload),
    });
  });

  it('maps an assistant Stop to AGENT_GENERATED evidence, never a user statement', () => {
    const turn = beginTurn();
    ingestion.captureAcceptedConversationEvent(command(turn));
    const stop = ingestion.captureAcceptedConversationEvent(stopCommand(turn));

    expect(stop.outcome).toBe('COMMITTED');
    expect(
      db.get<{ role: string }>('SELECT role FROM se_evidence WHERE evidence_id = ?', stop.evidenceId),
    ).toEqual({ role: 'AGENT_GENERATED' });
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM se_evidence
         WHERE role NOT IN ('USER', 'AGENT_GENERATED')`,
      )?.n,
    ).toBe(0);
  });

  it('round-trips exact UTF-8 half-open spans', () => {
    // Astral plane, combining marks, CRLF/LF mixing and CJK/Latin mixing: the
    // span must count canonical UTF-8 bytes, never JavaScript UTF-16 units.
    const payload = '你好 world 🧠\r\né second\nthird line';
    const turn = beginTurn();
    const result = ingestion.captureAcceptedConversationEvent(command(turn, { payload }));

    const bundle = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: [result.evidenceSpanId],
    });
    expect(bundle.spans).toHaveLength(1);
    const span = bundle.spans[0];
    expect(span).toMatchObject({
      evidenceSpanId: result.evidenceSpanId,
      evidenceId: result.evidenceId,
      sourceRevisionId: result.sourceRevisionId,
      role: 'USER',
      projectId,
      startUtf8Byte: 0,
      endUtf8Byte: Buffer.byteLength(payload, 'utf8'),
      quoteSha256: sha256(payload),
      quote: payload,
      eligibleForCognition: true,
      eligibleForContext: true,
      lineStart: 1,
      lineEnd: 3,
    });
    expect(span?.endUtf8Byte).toBeGreaterThan(payload.length);
  });

  it('rejects an EvidenceSpan whose quote hash or byte boundary disagrees', () => {
    const firstTurn = beginTurn('native-turn-hash');
    const first = ingestion.captureAcceptedConversationEvent(command(firstTurn));
    db.run(
      `UPDATE se_evidence_spans SET quote_sha256 = ?
       WHERE evidence_span_id = ?`,
      sha256('tampered quote'),
      first.evidenceSpanId,
    );
    expect(() =>
      sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId,
        purpose: 'USER_INSPECTION',
        evidenceSpanIds: [first.evidenceSpanId],
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }));

    // A span starting mid-code-point stays hash-consistent yet must still be
    // refused: the byte boundary itself is not a canonical UTF-8 boundary.
    const boundaryPayload = '你好🧠 tail';
    const secondTurn = beginTurn('native-turn-boundary');
    const second = ingestion.captureAcceptedConversationEvent(
      command(secondTurn, { payload: boundaryPayload }),
    );
    const bytes = Buffer.from(boundaryPayload, 'utf8');
    const misaligned = bytes.subarray(1);
    db.run(
      `UPDATE se_evidence_spans
       SET start_utf8_byte = 1, quote_sha256 = ?
       WHERE evidence_span_id = ?`,
      `sha256:${createHash('sha256').update(misaligned).digest('hex')}`,
      second.evidenceSpanId,
    );
    expect(() =>
      sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId,
        purpose: 'USER_INSPECTION',
        evidenceSpanIds: [second.evidenceSpanId],
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }));
  });

  it('replay of the same connector event returns the same Evidence identity', () => {
    const turn = beginTurn();
    const first = ingestion.captureAcceptedConversationEvent(command(turn));
    const replay = ingestion.captureAcceptedConversationEvent(command(turn));

    expect(replay).toEqual({
      outcome: 'REPLAYED',
      sourceRevisionId: first.sourceRevisionId,
      evidenceId: first.evidenceId,
      evidenceSpanId: first.evidenceSpanId,
      sourceGeneration: first.sourceGeneration,
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence_spans')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(1);
  });

  it('tombstoned turn cannot be recreated through generalized source ingestion', () => {
    const turn = beginTurn();
    ingestion.captureAcceptedConversationEvent(command(turn));
    dataLifecycle.requestDeleteSource({
      turnId: turn.turnId,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: turn.nativeTurnId,
      projectId,
    });

    expect(() => ingestion.captureAcceptedConversationEvent(command(turn))).toThrowError(
      expect.objectContaining({ code: 'SOURCE_EVIDENCE_TURN_DELETED' }),
    );
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
  });

  it('serves AROUND_REVISION and AFTER_COVERAGE reads in source order', () => {
    const turn = beginTurn();
    const prompt = ingestion.captureAcceptedConversationEvent(command(turn, { payload: 'p1' }));
    const stopOne = ingestion.captureAcceptedConversationEvent(stopCommand(turn, { payload: 's1' }));
    const stopTwo = ingestion.captureAcceptedConversationEvent(
      stopCommand(turn, {
        eventIdentityKey: `event:${turn.turnId}:stop:2`,
        acceptanceSeq: 3,
        payload: 's2',
        stopCycle: 2,
      }),
    );

    const around = sourceEvidence.read({
      mode: 'AROUND_REVISION',
      projectId,
      purpose: 'LOCAL_CONTEXT',
      sourceRevisionId: stopOne.sourceRevisionId,
      window: 1,
    });
    expect(around.spans.map((span) => span.sourceRevisionId)).toEqual([
      prompt.sourceRevisionId,
      stopOne.sourceRevisionId,
      stopTwo.sourceRevisionId,
    ]);

    const after = sourceEvidence.read({
      mode: 'AFTER_COVERAGE',
      projectId,
      purpose: 'AUTOMATIC_COVERAGE',
      sourceId: around.spans[0]?.sourceId as string,
      afterRevisionSeq: 1,
      limit: 10,
    });
    expect(after.spans.map((span) => span.sourceRevisionId)).toEqual([
      stopOne.sourceRevisionId,
      stopTwo.sourceRevisionId,
    ]);
    const bounded = sourceEvidence.read({
      mode: 'AFTER_COVERAGE',
      projectId,
      purpose: 'AUTOMATIC_COVERAGE',
      sourceId: around.spans[0]?.sourceId as string,
      afterRevisionSeq: 1,
      limit: 1,
    });
    expect(bounded.spans.map((span) => span.sourceRevisionId)).toEqual([stopOne.sourceRevisionId]);
  });

  it('does not leak evidence across Projects through the read port', () => {
    const otherProject = userControl.createProject('Beta').projectId;
    const turn = beginTurn();
    const committed = ingestion.captureAcceptedConversationEvent(command(turn));

    expect(
      sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId: otherProject,
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: [committed.evidenceSpanId],
      }).spans,
    ).toEqual([]);
    expect(
      sourceEvidence.read({
        mode: 'AROUND_REVISION',
        projectId: otherProject,
        purpose: 'LOCAL_CONTEXT',
        sourceRevisionId: committed.sourceRevisionId,
        window: 1,
      }).spans,
    ).toEqual([]);
  });
});
