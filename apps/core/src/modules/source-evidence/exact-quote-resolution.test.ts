import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteConnectorTurnRepository } from '../../adapters/sqlite/connector-turn-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ConnectorTurns } from '../connector-turn/connector-turn.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { UserControl } from '../user-control/user-control.js';
import { SourceEvidence } from './source-evidence.js';

/**
 * F1-05: the explicit-command exact-quote target resolution. A quote that
 * matches exactly one Evidence in the Project yields a byte/hash-verified
 * sub-span (created once, then reused); zero matches stay NOT_FOUND and two
 * or more stay AMBIGUOUS — nothing is ever guessed.
 */
describe('SourceEvidence.resolveExactQuote (F1-05 explicit command target)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let sourceEvidence: SourceEvidence;
  let userControl: UserControl;
  let turns: ConnectorTurns;
  let registrationId: string;
  let projectId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-exact-quote-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
      new SqliteConfigurationRepository(db),
    );
    userControl = new UserControl(new SqliteUserControlRepository(db));
    turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
    registrationId = userControl.registerAgent('codex', 'enabled').agentRegistrationId;
    projectId = userControl.createProject('Alpha').projectId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function captureUserPrompt(payload: string, nativeTurnId: string, project = projectId): void {
    const turn = turns.begin({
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
    sourceEvidence.captureConversation({
      turnId: turn.turnId,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      projectId: project,
      eventIdentityKey: `event-${nativeTurnId}`,
      acceptanceSeq: 1,
      agentSessionGeneration: 1,
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload,
      payloadSha256: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
      stopCycle: null,
      stopHookActive: null,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
      receivedAtMs: 1,
    });
  }

  it('resolves a unique quote to a byte-verified sub-span and reuses it on replay', () => {
    const body = '第一段。请记住这段 unique-orchard-marker 内容。尾巴。';
    captureUserPrompt(body, 'native-turn-1');
    const first = sourceEvidence.resolveExactQuote({
      projectId,
      quote: 'unique-orchard-marker',
    });
    expect(first.outcome).toBe('UNIQUE');
    if (first.outcome !== 'UNIQUE') {
      return;
    }
    expect(first.span.quote).toBe('unique-orchard-marker');
    expect(first.span.eligibleForCognition).toBe(true);
    // The sub-span is a real UTF-8 half-open byte interval inside the body.
    const bodyBytes = Buffer.from(body, 'utf8');
    const quoteBytes = Buffer.from('unique-orchard-marker', 'utf8');
    expect(first.span.startUtf8Byte).toBe(bodyBytes.indexOf(quoteBytes));
    expect(first.span.endUtf8Byte).toBe(first.span.startUtf8Byte + quoteBytes.length);

    const replay = sourceEvidence.resolveExactQuote({
      projectId,
      quote: 'unique-orchard-marker',
    });
    expect(replay.outcome).toBe('UNIQUE');
    if (replay.outcome !== 'UNIQUE') {
      return;
    }
    expect(replay.span.evidenceSpanId).toBe(first.span.evidenceSpanId);
  });

  it('returns NOT_FOUND when no Project evidence contains the quote', () => {
    captureUserPrompt('完全没有目标内容', 'native-turn-1');
    expect(
      sourceEvidence.resolveExactQuote({ projectId, quote: 'absent-marker-xyz' }).outcome,
    ).toBe('NOT_FOUND');
  });

  it('returns AMBIGUOUS when the quote matches more than one Evidence in the Project', () => {
    captureUserPrompt('repeated-marker 第一次', 'native-turn-1');
    captureUserPrompt('repeated-marker 第二次', 'native-turn-2');
    expect(
      sourceEvidence.resolveExactQuote({ projectId, quote: 'repeated-marker' }).outcome,
    ).toBe('AMBIGUOUS');
  });

  it('never resolves a quote against another Project', () => {
    const other = userControl.createProject('Beta').projectId;
    captureUserPrompt('foreign-marker 只在 Beta', 'native-turn-1', other);
    expect(
      sourceEvidence.resolveExactQuote({ projectId, quote: 'foreign-marker' }).outcome,
    ).toBe('NOT_FOUND');
  });

  it('resolves only same-Project deletion dependencies without loading evidence bodies', () => {
    captureUserPrompt('local dependency marker', 'native-turn-local');
    const other = userControl.createProject('Beta').projectId;
    captureUserPrompt('foreign dependency marker', 'native-turn-foreign', other);
    const local = db.get<{ evidence_span_id: string; source_revision_id: string; source_id: string }>(
      `SELECT span.evidence_span_id, revision.source_revision_id, revision.source_id
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       WHERE revision.project_id = ?`,
      projectId,
    );
    const foreign = db.get<{ evidence_span_id: string }>(
      `SELECT span.evidence_span_id
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       WHERE revision.project_id = ?`,
      other,
    );
    expect(local).toBeDefined();
    expect(foreign).toBeDefined();
    if (local === undefined || foreign === undefined) {
      return;
    }

    expect(
      sourceEvidence.findEvidenceTargetRefs({
        projectId,
        evidenceSpanIds: [local.evidence_span_id, foreign.evidence_span_id],
      }),
    ).toEqual([
      {
        evidenceSpanId: local.evidence_span_id,
        sourceRevisionId: local.source_revision_id,
        sourceId: local.source_id,
      },
    ]);
  });

  it('keeps astral Unicode byte offsets exact when the quote sits behind them', () => {
    const prefix = '🧠🧠 组合 é ';
    const body = `${prefix}astro-target-marker 后续`;
    captureUserPrompt(body, 'native-turn-1');
    const resolved = sourceEvidence.resolveExactQuote({ projectId, quote: 'astro-target-marker' });
    expect(resolved.outcome).toBe('UNIQUE');
    if (resolved.outcome !== 'UNIQUE') {
      return;
    }
    const bodyBytes = Buffer.from(body, 'utf8');
    expect(resolved.span.startUtf8Byte).toBe(bodyBytes.indexOf(Buffer.from('astro-target-marker')));
    expect(resolved.span.quote).toBe('astro-target-marker');
  });

  it('returns the canonical full-body span unchanged when the quote covers the whole evidence', () => {
    const body = 'whole-body-marker';
    captureUserPrompt(body, 'native-turn-1');
    const resolved = sourceEvidence.resolveExactQuote({ projectId, quote: body });
    expect(resolved.outcome).toBe('UNIQUE');
    if (resolved.outcome !== 'UNIQUE') {
      return;
    }
    const read = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: [resolved.span.evidenceSpanId],
    });
    expect(read.spans).toHaveLength(1);
    expect(read.spans[0]?.quote).toBe(body);
    // No second span was created for the identical byte range.
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM se_evidence_spans AS span
         JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
         JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
         WHERE revision.project_id = ?`,
        projectId,
      )?.n,
    ).toBe(1);
  });
});
