import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConnectorInboxRepository } from '../adapters/sqlite/connector-inbox-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ActivityLog } from './activity-log.js';
import {
  CoreVersionUnavailable,
  DiagnosticsCheckFailed,
  DiagnosticsReadModel,
  readInstalledCoreVersion,
} from './diagnostics-read-model.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function packageFile(contents: string): URL {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-version-'));
  tempDirs.push(dir);
  const path = join(dir, 'package.json');
  writeFileSync(path, contents);
  return pathToFileURL(path);
}

describe('installed core version diagnostics', () => {
  it('reports the exact installed package version', () => {
    expect(readInstalledCoreVersion(packageFile('{"version":"1.2.3"}'))).toBe('1.2.3');
  });

  it('does not disguise a damaged package as version 0.0.0', () => {
    expect(() => readInstalledCoreVersion(packageFile('{"version":'))).toThrow(
      CoreVersionUnavailable,
    );
    expect(() => readInstalledCoreVersion(packageFile('{}'))).toThrow(
      CoreVersionUnavailable,
    );
  });
});

describe('diagnostics summary owner-work counts', () => {
  it('counts accepted, running and retry_wait inbox rows as pending, failed as failed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-summary-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'test.db'), 5000);
    try {
      runMigrations(db, defaultMigrationsDir);
      db.run(
        `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
         VALUES ('project-1', 'Project', 1, 1)`,
      );
      db.run(
        `INSERT INTO uc_agent_registrations
           (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
         VALUES ('registration-1', 'codex', 'primary', 1, 1)`,
      );
      const inbox = new SqliteConnectorInboxRepository(db);
      const acceptAt = (ordinal: number): string => {
        db.run(
          `INSERT INTO lag_connector_turns
             (turn_id, agent_registration_id, connector_installation_id,
              native_session_id, native_turn_id, agent_session_generation,
              project_id, project_resolution, capture_permission_generation,
              deletion_generation_observed, state, opened_at_ms, ended_at_ms)
           VALUES (?, 'registration-1', 'installation-1', 'session-1', ?, 1,
                   'project-1', 'EXACT', 2, 0, 'ENDED', 1, 2)`,
          `turn-${ordinal}`,
          `native-turn-${ordinal}`,
        );
        return inbox.insertAccepted({
          identityKey: [
            'codex', 'installation-1', 'session-1', `native-turn-${ordinal}`,
            'USER_PROMPT_SUBMITTED',
          ].join('\u0000'),
          turnId: `turn-${ordinal}`,
          agentRegistrationId: 'registration-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          projectId: 'project-1',
          projectResolution: 'EXACT',
          eventKind: 'USER_PROMPT_SUBMITTED',
          nativeSessionId: 'session-1',
          nativeTurnId: `native-turn-${ordinal}`,
          stopCycle: null,
          stopHookActive: null,
          bridgeRequestId: `bridge-${ordinal}`,
          payloadSha256: `sha256:${ordinal}`,
          payload: `payload-${ordinal}`,
          permissionGeneration: 2,
          deletionGenerationObserved: 0,
          occurredAtMs: null,
          capturedAtMs: 1,
        }).inboxId;
      };
      const accepted = acceptAt(1);
      const running = acceptAt(2);
      const retrying = acceptAt(3);
      const failed = acceptAt(4);
      const claims = inbox.claimDue(Date.now(), 10, 30_000);
      expect(claims.map((claim) => claim.record.inboxId)).toEqual([
        accepted,
        running,
        retrying,
        failed,
      ]);
      inbox.failClaimRetry(accepted, claims[0]!.claimToken, Date.now() + 60_000, 'TRANSIENT');
      inbox.failClaimTerminal(retrying, claims[2]!.claimToken, 'TERMINAL');
      inbox.releaseClaim(failed, claims[3]!.claimToken, 'accepted');

      const diagnostics = new DiagnosticsReadModel(db, new ActivityLog(db));
      const summary = diagnostics.summary();
      expect(summary.pendingJobs).toBe(3);
      expect(summary.failedJobs).toBe(1);
      expect(diagnostics.recheck()).toMatchObject({
        checkedAtMs: expect.any(Number),
        database: { quickCheck: 'OK', foreignKeyViolations: 0 },
        diagnostics: { pendingJobs: 3, failedJobs: 1 },
      });
    } finally {
      db.close();
    }
  });

  it('fails with the typed quick-check code when SQLite reports damaged pages', () => {
    const damagedDb = {
      all: (sql: string) => {
        if (sql === 'PRAGMA quick_check') {
          return [{ quick_check: '*** in database main ***' }];
        }
        throw new Error(`unexpected SQL after failed quick_check: ${sql}`);
      },
    } as unknown as SqliteDatabase;
    const diagnostics = new DiagnosticsReadModel(damagedDb, new ActivityLog(damagedDb));

    expect(() => diagnostics.recheck()).toThrow(DiagnosticsCheckFailed);
    expect(() => diagnostics.recheck()).toThrow('DIAGNOSTICS_QUICK_CHECK_FAILED');
  });

  it('fails with the typed foreign-key code for a real broken SQLite owner reference', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-fk-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'test.db'), 5000);
    try {
      runMigrations(db, defaultMigrationsDir);
      db.exec('PRAGMA foreign_keys = OFF');
      db.run(
         `INSERT INTO cg_operations
           (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
         VALUES ('operation-broken-fk', 'missing-trigger', 'received', 'sha256:broken', 1, 1)`,
      );
      db.exec('PRAGMA foreign_keys = ON');
      const diagnostics = new DiagnosticsReadModel(db, new ActivityLog(db));

      expect(() => diagnostics.recheck()).toThrow(DiagnosticsCheckFailed);
      expect(() => diagnostics.recheck()).toThrow('DIAGNOSTICS_FOREIGN_KEY_CHECK_FAILED');
    } finally {
      db.close();
    }
  });

  it('reports the cognition lane in plain counts plus technical details (F1-06)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-cognition-'));
    tempDirs.push(dir);
    const db = openDatabase(join(dir, 'test.db'), 5000);
    try {
      runMigrations(db, defaultMigrationsDir);
      db.run(
        `INSERT INTO cg_distillation_states
           (subject_key, subject_kind, agent_registration_id, connector_installation_id,
            native_session_id, project_id, open_tail_revision_id, processor_version,
            created_at_ms, updated_at_ms)
         VALUES ('stream-1', 'CONVERSATION_STREAM', 'registration-1', 'installation-1',
                 'session-1', 'project-1', 'tail-revision-1', 'f1-automatic-coverage-v1', 1, 1),
                ('stream-2', 'CONVERSATION_STREAM', 'registration-1', 'installation-1',
                 'session-2', 'project-1', NULL, 'f1-automatic-coverage-v1', 1, 1)`,
      );
      db.run(
        `INSERT INTO cg_triggers
           (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
         VALUES ('trigger-1', 'AUTOMATIC_WINDOW', 0, 'f1-automatic-coverage-v1', 10, 1),
                ('trigger-2', 'AUTOMATIC_WINDOW', 0, 'f1-automatic-coverage-v1', 10, 1),
                ('trigger-3', 'AUTOMATIC_WINDOW', 0, 'f1-automatic-coverage-v1', 10, 1)`,
      );
      db.run(
        `INSERT INTO cg_operations
           (operation_id, trigger_id, state, input_digest, failure_code, created_at_ms, updated_at_ms, terminal_at_ms)
         VALUES ('operation-pending', 'trigger-1', 'received', 'sha256:a', NULL, 1, 1, NULL),
                ('operation-failed', 'trigger-2', 'failed', 'sha256:b', 'MODEL_HTTP_PERMANENT', 1, 1, 2),
                ('operation-processing', 'trigger-3', 'interpreting', 'sha256:c', NULL, 1, 1, NULL)`,
      );
      db.run(
        `UPDATE cg_operations SET claim_token = 'token-1', claimed_at_ms = 1, lease_until_ms = 2
         WHERE operation_id = 'operation-processing'`,
      );
      db.run(
        `INSERT INTO cg_coverage_segments
           (segment_id, subject_key, channel, kind, start_seq, end_seq,
            source_revision_refs_json, evidence_span_refs_json, window_status, created_at_ms)
         VALUES ('seg-1', 'stream-1', 'AUTOMATIC', 'COVERED', 1, 2, '["r1"]', '["s1"]', 'COVERED', 1),
                ('seg-2', 'stream-1', 'AUTOMATIC', 'HOLE', 3, 3, '["r2"]', '["s2"]', 'MODEL_FAILED', 1),
                ('seg-3', 'stream-1', 'AUTOMATIC', 'OPEN_TAIL', 4, 4, '["r3"]', '["s3"]', 'OPEN_TAIL', 1)`,
      );
      db.run(
        `INSERT INTO app_cognition_fts_work_receipts
           (revision_id, cognition_id, status, created_at_ms, applied_at_ms)
         VALUES ('revision-1', 'cognition-1', 'done', 1, 2),
                ('revision-2', 'cognition-2', 'pending', 2, NULL)`,
      );
      db.run(
        `UPDATE app_cognition_fts_watermark SET applied_receipt_seq = 1, updated_at_ms = 2
         WHERE watermark_id = 1`,
      );

      const summary = new DiagnosticsReadModel(db, new ActivityLog(db)).summary();
      expect(summary.cognition).toEqual({
        pendingOperations: 1,
        processingOperations: 1,
        failedOperations: 1,
        openTails: 1,
        conflictOperations: 0,
        technical: {
          processorVersion: 'f1-automatic-coverage-v1',
          coveredSegments: 1,
          holeSegments: 1,
          lexicalPendingReceipts: 1,
          lexicalFailedReceipts: 0,
          lexicalWatermarkSeq: 1,
          semanticRelations: 0,
        },
      });
    } finally {
      db.close();
    }
  });
});
