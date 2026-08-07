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
import { sourceTargetKey } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { CaptureConversationCommand } from '../modules/source-evidence/source-evidence-contract.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { Cognition, CognitionConfiguration } from '../modules/cognition/cognition.js';
import type { CognitionLexicalProjectionPort } from '../modules/cognition/cognition-contract.js';
import { DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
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
    dataLifecycle.attachLifecycle({
      participants: [sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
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
    const source = new SqliteSourceEvidenceRepository(db).findConversationSource(
      sourceTargetKey({
        turnId: turn.turnId,
        agentRegistrationId: registrationId,
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: turn.nativeTurnId,
        projectId,
      }),
    );
    if (source === null) {
      throw new Error('committed conversation source is missing');
    }
    dataLifecycle.requestDeleteSource(source.sourceId);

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


describe('source ingestion: manual file import (F1-02)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let ingestion: SourceIngestion;
  let cognition: Cognition;
  let projectId: string;
  let userId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-file-import-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    const lexicalStore = new SqliteCognitionLexicalStore(db);
    const lexicalIndex: CognitionLexicalIndex = new CognitionLexicalIndex({
      store: lexicalStore,
      projectionSource: (): CognitionLexicalProjectionPort => cognition,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    cognition = new Cognition({
      repository: new SqliteCognitionRepository(db),
      sourceEvidence,
      dataLifecycle,
      modelResolver: () => Promise.resolve(null),
      configuration: new CognitionConfiguration(new SqliteConfigurationRepository(db)),
      distillation: new DistillationConfiguration({
        configurationStore: new SqliteConfigurationRepository(db),
        activeModelBudgets: () => null,
      }),
      relationCandidates: lexicalIndex,
      lexicalReceipts: lexicalStore,
      userId: () => userControl.getState().userId,
      modelTimeoutMs: () => 5_000,
      evidenceWaitMaxMs: () => 30_000,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
    });
    ingestion = new SourceIngestion(sourceEvidence, {
      dataLifecycle,
      transact: <T>(operation: () => T): T => db.transaction(operation),
      enqueueDistillation: (input) => cognition.enqueueFileDistillation(input),
    });
    projectId = userControl.createProject('Alpha').projectId;
    userId = userControl.getState().userId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const MIB = 1024 * 1024;

  function importCommand(overrides: Record<string, unknown> = {}) {
    const { text, ...rest } = overrides;
    const resolvedText = (text as string | undefined) ?? '# 标题\n\n第一段 first\n\n第二段 second 世界\n';
    return {
      importRequestId: 'import-request-1',
      projectId,
      userId,
      mode: 'IMPORT_ONLY',
      fileName: 'notes.md',
      declaredContentType: 'text/markdown',
      bytes: Buffer.from(resolvedText, 'utf8'),
      maxSizeBytes: 10 * MIB,
      ...rest,
    } as const;
  }

  it('imports a UTF-8 markdown file stripping only the BOM', () => {
    const text = '# 标题\n\n第一段 first\n\n第二段 second 世界\n';
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
    const result = ingestion.importManualFile(importCommand({ bytes }));

    expect(result.outcome).toBe('COMMITTED');
    expect(result.transformCode).toBe('UTF8_BOM_STRIPPED');
    expect(result.originalByteLength).toBe(bytes.length);
    expect(result.canonicalByteLength).toBe(bytes.length - 3);
    const canonicalSha = `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
    expect(result.canonicalSha256).toBe(canonicalSha);
    expect(result.originalSha256).toBe(
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    );

    const fileSource = db.get<{
      import_operation_id: string;
      original_sha256: string;
      original_byte_length: number;
      canonical_sha256: string;
      canonical_byte_length: number;
      transform_code: string;
    }>('SELECT * FROM se_file_sources WHERE source_id = ?', result.sourceId);
    expect(fileSource).toMatchObject({
      original_sha256: result.originalSha256,
      original_byte_length: bytes.length,
      canonical_sha256: canonicalSha,
      canonical_byte_length: bytes.length - 3,
      transform_code: 'UTF8_BOM_STRIPPED',
    });

    const source = sourceEvidence.findSourceById(result.sourceId);
    expect(source).toMatchObject({
      sourceKind: 'MANUAL_FILE',
      projectId,
      projectStatus: 'RESOLVED',
      turnId: null,
      agentRegistrationId: null,
    });

    // The content object holds the canonical text byte-for-byte.
    const revision = sourceEvidence.findCommittedEvent(`file\u0000import-request-1`);
    expect(revision).toMatchObject({
      sourceRevisionId: result.sourceRevisionId,
      revisionKind: 'MANUAL_FILE_IMPORTED',
      turnId: null,
      nativeTurnId: null,
      stopCycle: null,
      stopHookActive: null,
      agentSessionGeneration: null,
      projectId,
    });
    const content = db.get<{ payload: string }>(
      'SELECT content.payload FROM se_content_objects AS content JOIN se_source_revisions AS revision ON revision.content_id = content.content_id WHERE revision.source_revision_id = ?',
      result.sourceRevisionId,
    );
    expect(content?.payload).toBe(text);

    // One canonical full-body span plus one span per paragraph (3 paragraphs).
    const spans = db.all<{ start_utf8_byte: number; end_utf8_byte: number; quote_sha256: string }>(
      `SELECT span.start_utf8_byte, span.end_utf8_byte, span.quote_sha256
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       WHERE evidence.source_revision_id = ?
       ORDER BY span.start_utf8_byte`,
      result.sourceRevisionId,
    );
    expect(spans.length).toBe(4);
    const canonical = spans.find(
      (span) => span.start_utf8_byte === 0 && span.end_utf8_byte === bytes.length - 3,
    );
    expect(canonical?.quote_sha256).toBe(canonicalSha);
    const paragraphs = spans.filter((span) => span !== canonical);
    expect(paragraphs).toHaveLength(3);

    // The click authorized exactly this operation, nothing wider.
    const operation = db.get<{
      permission_id: string;
      mode: string;
      import_request_id: string;
    }>('SELECT permission_id, mode, import_request_id FROM se_import_operations WHERE source_id = ?', result.sourceId);
    expect(operation).toMatchObject({ mode: 'IMPORT_ONLY', import_request_id: 'import-request-1' });
    const importOperationId = fileSource?.import_operation_id as string;
    const granted = dataLifecycle.checkEligibility({
      useKind: 'MANUAL_FILE_IMPORT',
      scope: {
        userId, projectId, agentRegistrationId: null, sourceId: null,
        operationId: importOperationId, processingLocation: null, providerId: null,
        profileGeneration: null,
      },
    });
    expect(granted).toMatchObject({ eligible: true, matchedPermissionIds: [operation?.permission_id] });
    const other = dataLifecycle.checkEligibility({
      useKind: 'MANUAL_FILE_IMPORT',
      scope: {
        userId, projectId, agentRegistrationId: null, sourceId: null,
        operationId: 'some-other-operation', processingLocation: null, providerId: null,
        profileGeneration: null,
      },
    });
    expect(other.eligible).toBe(false);
  });

  it('keeps CRLF and every other byte untouched when there is no BOM', () => {
    const text = 'line one\r\n\r\nline two \u00e9\r\n';
    const result = ingestion.importManualFile(importCommand({ text, fileName: 'a.txt', declaredContentType: 'text/plain' }));
    expect(result.transformCode).toBe('IDENTITY');
    expect(result.canonicalByteLength).toBe(Buffer.byteLength(text, 'utf8'));
    const content = db.get<{ payload: string }>(
      'SELECT content.payload FROM se_content_objects AS content JOIN se_source_revisions AS revision ON revision.content_id = content.content_id WHERE revision.source_revision_id = ?',
      result.sourceRevisionId,
    );
    expect(content?.payload).toBe(text);
  });

  it('rejects invalid UTF-8 bytes without creating anything', () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x42]);
    expect(() => ingestion.importManualFile(importCommand({ bytes, fileName: 'bad.txt', declaredContentType: 'text/plain' }))).toThrowError(
      expect.objectContaining({ code: 'SOURCE_FILE_IMPORT_INVALID' }),
    );
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM se_sources WHERE source_kind = 'MANUAL_FILE'")?.n).toBe(0);
  });

  it('rejects a file over the effective size limit', () => {
    const bytes = Buffer.alloc(2048, 0x61);
    expect(() => ingestion.importManualFile(importCommand({ bytes, fileName: 'big.txt', declaredContentType: 'text/plain', maxSizeBytes: 1024 }))).toThrowError(
      expect.objectContaining({ code: 'FILE_TOO_LARGE' }),
    );
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(0);
  });

  it('rejects an unsupported extension and a MIME/extension mismatch', () => {
    expect(() => ingestion.importManualFile(importCommand({ fileName: 'image.png', declaredContentType: 'image/png' }))).toThrowError(
      expect.objectContaining({ code: 'SOURCE_FILE_IMPORT_INVALID' }),
    );
    expect(() => ingestion.importManualFile(importCommand({ fileName: 'notes.md', declaredContentType: 'application/octet-stream' }))).toThrowError(
      expect.objectContaining({ code: 'SOURCE_FILE_IMPORT_INVALID' }),
    );
    expect(() => ingestion.importManualFile(importCommand({ fileName: 'notes.md', declaredContentType: 'image/png' }))).toThrowError(
      expect.objectContaining({ code: 'SOURCE_FILE_IMPORT_INVALID' }),
    );
  });

  it('replays the same importRequestId into the same Source and rejects conflicting facts', () => {
    const first = ingestion.importManualFile(importCommand({}));
    const replay = ingestion.importManualFile(importCommand({}));
    expect(replay.outcome).toBe('REPLAYED');
    expect(replay.sourceId).toBe(first.sourceId);
    expect(replay.sourceRevisionId).toBe(first.sourceRevisionId);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(1);

    expect(() => ingestion.importManualFile(importCommand({ text: 'different body' }))).toThrowError(
      expect.objectContaining({ code: 'IMPORT_REQUEST_CONFLICT' }),
    );
    expect(() => ingestion.importManualFile(importCommand({ mode: 'IMPORT_ONLY', projectId: userControl.createProject('Beta').projectId }))).toThrowError(
      expect.objectContaining({ code: 'IMPORT_REQUEST_CONFLICT' }),
    );
  });

  it('rejects a retained importRequestId after its Source was deleted without treating it as corruption', () => {
    const first = ingestion.importManualFile(importCommand({}));
    dataLifecycle.attachLifecycle({
      participants: [sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
    expect(dataLifecycle.requestDeleteSource(first.sourceId)).toMatchObject({ completed: true });

    expect(() => ingestion.importManualFile(importCommand({}))).toThrowError(
      expect.objectContaining({ code: 'SOURCE_FILE_IMPORT_DELETED' }),
    );
    expect(db.get('SELECT source_id FROM se_sources WHERE source_id = ?', first.sourceId)).toBeUndefined();
  });

  it('shares the content object for identical bytes while keeping two provenance Sources', () => {
    const text = 'identical bytes for two imports';
    const first = ingestion.importManualFile(importCommand({ text }));
    const second = ingestion.importManualFile(importCommand({ text, importRequestId: 'import-request-2' }));

    expect(second.outcome).toBe('COMMITTED');
    expect(second.sourceId).not.toBe(first.sourceId);
    const contentIds = db.all<{ content_id: string }>(
      `SELECT revision.content_id FROM se_source_revisions AS revision
       WHERE revision.source_revision_id IN (?, ?)`,
      first.sourceRevisionId,
      second.sourceRevisionId,
    );
    expect(contentIds[0]?.content_id).toBe(contentIds[1]?.content_id);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(2);
  });

  it('IMPORT_AND_DISTILL commits the import and enqueues the real chunked DISTILL operation', () => {
    const result = ingestion.importManualFile(
      importCommand({ mode: 'IMPORT_AND_DISTILL', importRequestId: 'import-request-distill' }),
    );
    expect(result.mode).toBe('IMPORT_AND_DISTILL');
    const operationId = result.distillationOperationId;
    expect(operationId).not.toBeNull();
    // The operation is real durable MODEL work bound to the file subject, at
    // the manual-file priority below explicit commands.
    const operation = db.get<{ state: string; trigger_id: string }>(
      "SELECT state, trigger_id FROM cg_operations WHERE operation_id = ?",
      operationId as string,
    );
    expect(operation?.state).toBe('received');
    const trigger = db.get<{ kind: string; priority: number; subject_key: string }>(
      'SELECT kind, priority, subject_key FROM cg_triggers WHERE trigger_id = ?',
      operation?.trigger_id as string,
    );
    expect(trigger).toMatchObject({ kind: 'AUTOMATIC_WINDOW', priority: 50 });
    const state = db.get<{ subject_kind: string; source_revision_id: string }>(
      'SELECT subject_kind, source_revision_id FROM cg_distillation_states WHERE subject_key = ?',
      trigger?.subject_key as string,
    );
    expect(state).toMatchObject({
      subject_kind: 'FILE_DISTILLATION',
      source_revision_id: result.sourceRevisionId,
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_import_operations')?.n).toBe(1);
    // A replayed request returns the same import and never enqueues a second live operation.
    const replay = ingestion.importManualFile(
      importCommand({ mode: 'IMPORT_AND_DISTILL', importRequestId: 'import-request-distill' }),
    );
    expect(replay.outcome).toBe('REPLAYED');
    expect(replay.distillationOperationId).toBe(result.distillationOperationId);
  });
});
