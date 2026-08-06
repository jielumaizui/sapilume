import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConnectorInboxRepository } from '../adapters/sqlite/connector-inbox-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ActivityLog } from './activity-log.js';
import {
  CoreVersionUnavailable,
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
           (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
         VALUES ('registration-1', 'codex', 1, 1)`,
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

      const summary = new DiagnosticsReadModel(db, new ActivityLog(db)).summary();
      expect(summary.pendingJobs).toBe(3);
      expect(summary.failedJobs).toBe(1);
    } finally {
      db.close();
    }
  });
});
