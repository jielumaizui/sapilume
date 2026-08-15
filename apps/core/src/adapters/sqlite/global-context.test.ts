import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteContextRepository } from './context-repository.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global Context repository', () => {
  it('persists a Project-free frozen pack and invalidates it through normalized Source refs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-context-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, source_generation,
         lifecycle_state, created_at_ms
       ) VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('origin-1'),
    );
    const repository = new SqliteContextRepository(database);
    repository.persist({
      packId: 'pack-1',
      packIdentity: 'pack-identity-1',
      requestIdentity: 'request-identity-1',
      runId: 'run-1',
      request: {
        runId: 'run-1',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
      },
      evaluatedAtMs: 1,
      deadlineMs: Number.MAX_SAFE_INTEGER,
      cognitionWatermark: '0',
      contextWatermark: 0,
      retrievalTrace: {
        evaluatedAtMs: 1,
        cognitionWatermark: '0',
        contextWatermark: 0,
        eligibilityDigest: '0'.repeat(64),
        deletionGeneration: 0,
        rejectionCounts: {
          DELIVERY_DENIED: 0,
          INFLUENCE_NOT_RETRIEVAL: 0,
          NOT_YET_EFFECTIVE: 0,
          TEMPORALLY_EXPIRED: 0,
        },
        eligibleCount: 0,
        lexicalCandidateCount: 0,
        lexicalState: 'USED',
        vectorCandidateCount: 0,
        vectorState: 'DISABLED_INDEX',
        relationCandidateCount: 0,
        relationState: 'NOT_USED_NO_SEEDS',
        rerankCandidateCount: 2,
        rerankState: 'USED',
        rerankReceipt: {
          profileId: 'reranker-1',
          profileGeneration: 1,
          permissionId: 'permission-1',
          permissionGeneration: 1,
          destinationFingerprint: `sha256:${'a'.repeat(64)}`,
          capabilityFingerprint: `sha256:${'b'.repeat(64)}`,
          candidateDigest: 'c'.repeat(64),
        },
      },
      rendererVersion: 'test-v1',
      items: [],
      sourceIds: ['source-1'],
      decisions: [],
      renderedContent: '',
      truncated: false,
    });

    expect(repository.readFrozen({
      runId: 'run-1',
      nativeTurnId: 'turn-1',
      packIdentity: 'pack-identity-1',
    })).toEqual({ packIdentity: 'pack-identity-1', content: '', truncated: false });
    expect(repository.readExplanation('pack-1')?.retrievalTrace).toMatchObject({
      rerankCandidateCount: 2,
      rerankState: 'USED',
      rerankReceipt: {
        profileId: 'reranker-1',
        permissionId: 'permission-1',
        candidateDigest: 'c'.repeat(64),
      },
    });
    expect(repository.invalidateSource('source-1', 2)).toBe(1);
    expect(repository.readFrozen({
      runId: 'run-1',
      nativeTurnId: 'turn-1',
      packIdentity: 'pack-identity-1',
    })).toBeNull();
    expect(database.get(`SELECT state FROM ct_work_receipts`)).toEqual({ state: 'completed' });
  });
});
