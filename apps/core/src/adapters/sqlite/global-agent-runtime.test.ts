import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteAgentRuntimeRepository } from './agent-runtime-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global AgentRuntime repository', () => {
  it('coordinates, replays and reconciles more than the Control Center page size exactly', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    const delivered = repository.insertRunWithDelivery({
      runId: 'run-1',
      turnId: 'turn-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      contextPermissionGeneration: 2,
      deletionGenerationObserved: 0,
      observability: 'OBSERVABLE',
      state: 'OPEN',
    }, {
      outcome: 'INDEX_STALE',
      contextPackIdentity: null,
      durationMs: 7,
      content: null,
    });

    expect(delivered).toMatchObject({
      record: { runId: 'run-1', turnId: 'turn-1' },
      delivery: { outcome: 'INDEX_STALE', contextPackIdentity: null },
    });
    expect(repository.listOpenRuns(10)).toEqual([delivered.record]);
    for (let index = 2; index <= 102; index += 1) {
      repository.insertRunWithDelivery({
        runId: `run-${index}`,
        turnId: `turn-${index}`,
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: index === 102 ? 'session-current' : `session-${index}`,
        nativeTurnId: `native-turn-${index}`,
        contextPermissionGeneration: 2,
        deletionGenerationObserved: 0,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      }, {
        outcome: 'INDEX_STALE',
        contextPackIdentity: null,
        durationMs: 1,
        content: null,
      });
    }
    expect(repository.findLatestOpenRunForSession({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-current',
    })?.runId).toBe('run-102');
    expect(repository.deleteRunsForAgentOutsideSession({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      activeNativeSessionIds: ['session-current'],
    })).toBe(101);
    expect(database.get<{ count: number }>(
      'SELECT count(*) AS count FROM ar_run_coordination_records',
    )?.count).toBe(1);
    expect(database.get<{ count: number }>(
      'SELECT count(*) AS count FROM ar_context_delivery_results',
    )?.count).toBe(1);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('owns Context turns independently from SourceEvidence ConnectorTurns', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-owner-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    repository.insertRunWithDelivery({
      runId: 'context-run-1',
      turnId: 'context-turn-without-source-capture',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
      observability: 'OBSERVABLE',
      state: 'OPEN',
    }, {
      outcome: 'INDEX_STALE',
      contextPackIdentity: null,
      durationMs: 1,
      content: null,
    });

    expect(repository.findRunByTurnId('context-turn-without-source-capture')).toMatchObject({
      runId: 'context-run-1',
      turnId: 'context-turn-without-source-capture',
    });
    expect(database.get<{ count: number }>(
      'SELECT count(*) AS count FROM se_connector_turns',
    )?.count).toBe(0);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });
});
