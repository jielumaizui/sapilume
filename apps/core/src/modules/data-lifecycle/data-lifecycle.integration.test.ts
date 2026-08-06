import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from './data-lifecycle.js';

const TEST_DELETION_RETRY_POLICY = { maxAttempts: 5, delayMs: () => 1 } as const;

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

describe('DataLifecycle scoped grants and lifecycle', () => {
  let dir: string;
  let db: SqliteDatabase;
  let dataLifecycle: DataLifecycle;
  let userId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-data-lifecycle-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    userId = 'user-1';
    db.run(
      `INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
       VALUES (?, 'en', 'done', 1, 1)`,
      userId,
    );
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const captureScope = () => ({
    userId,
    agentRegistrationId: null,
    projectId: null,
    sourceId: null,
    operationId: null,
    processingLocation: null,
    providerId: null,
    profileGeneration: null,
  });

  it('applies revocation prospectively: new eligibility checks fail immediately', () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId });
    const grantedEpoch = dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      scope: captureScope(),
    });
    expect(grantedEpoch).toEqual({
      eligible: true,
      generation: 2,
      matchedPermissionIds: [expect.any(String)],
      profileFingerprint: null,
    });

    dataLifecycle.revokeGrant(grantedEpoch.matchedPermissionIds[0] as string);

    // A consumer that snapshot the granted epoch can detect the revocation by
    // comparing generations; fresh checks are denied.
    const now = dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      scope: captureScope(),
    });
    expect(now.eligible).toBe(false);
    expect(now.generation).toBeGreaterThan(grantedEpoch.generation);
  });

  it('persists grant state across repository reloads', () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId });

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(
      reloaded.checkEligibility({ useKind: 'CONTEXT_DELIVERY', scope: captureScope() }),
    ).toEqual({
      eligible: true,
      generation: 2,
      matchedPermissionIds: [expect.any(String)],
      profileFingerprint: null,
    });
  });

  it('fails closed on a missing generation row instead of inventing a default', () => {
    db.run("DELETE FROM dl_data_use_generations WHERE use_kind = 'CONTEXT_DELIVERY'");

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(
      thrownBy(() =>
        reloaded.checkEligibility({ useKind: 'CONTEXT_DELIVERY', scope: captureScope() }),
      ),
    ).toMatchObject({ code: 'DATA_LIFECYCLE_STATE_CORRUPT' });
    expect(thrownBy(() => reloaded.listUseOverviews())).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
    expect(
      thrownBy(() => reloaded.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId })),
    ).toMatchObject({ code: 'DATA_LIFECYCLE_STATE_CORRUPT' });
  });

  it('fails closed on an unknown persisted grant state', () => {
    db.exec('PRAGMA foreign_keys = OFF');
    db.run('ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_plain');
    db.exec(`
      CREATE TABLE dl_data_use_grants (
        permission_id TEXT PRIMARY KEY,
        use_kind TEXT NOT NULL,
        user_id TEXT NOT NULL,
        agent_registration_id TEXT,
        project_id TEXT,
        source_id TEXT,
        operation_id TEXT,
        processing_location TEXT,
        provider_id TEXT,
        profile_generation INTEGER,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL,
        retention_policy TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )
    `);
    db.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, agent_registration_id, project_id,
         source_id, operation_id, processing_location, provider_id,
         profile_generation, state, generation, retention_policy,
         created_at_ms, updated_at_ms
       ) VALUES ('grant-1', 'NEW_CONVERSATION_CAPTURE', ?, NULL, NULL, NULL,
                 NULL, NULL, NULL, NULL, 'sometimes', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      userId,
    );

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    // The read model parses every persisted grant; unknown state is corruption.
    expect(thrownBy(() => reloaded.listUseOverviews())).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
    expect(
      thrownBy(() => reloaded.revokeGrant('grant-1')),
    ).toMatchObject({ code: 'DATA_LIFECYCLE_STATE_CORRUPT' });
  });

  it('durably resumes only the unfinished deletion participants after a restart', () => {
    const completed: string[] = [];
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'inbox',
          propagateSourceDeletion: () => completed.push('inbox'),
          propagateLegacySourceDeletion: () => undefined,
        },
        {
          participantName: 'source-evidence',
          propagateSourceDeletion: () => {
            throw new Error('simulated crash between participants');
          },
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => 4 },
      TEST_DELETION_RETRY_POLICY,
    );

    const identity = {
      turnId: 'canonical-turn-1',
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      projectId: 'project-1',
    };
    expect(() => dataLifecycle.requestDeleteSource(identity)).not.toThrow();
    expect(completed).toEqual(['inbox']);

    const resumed = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    resumed.attachLifecycle(
      [
        {
          participantName: 'inbox',
          propagateSourceDeletion: () => completed.push('inbox-again'),
          propagateLegacySourceDeletion: () => undefined,
        },
        {
          participantName: 'source-evidence',
          propagateSourceDeletion: (deletion) =>
            completed.push(`source:${deletion.sourceGeneration}`),
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => 99 },
      TEST_DELETION_RETRY_POLICY,
    );
    resumed.resumePendingDeletions(Date.now() + 1_000);

    expect(completed).toEqual(['inbox', 'source:4']);
  });

  it('resumes migrated pre-ConnectorTurn deletion work through the legacy owner contract', () => {
    const targetKey = 'registration-legacy\u0000session-legacy';
    db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, target_type, target_key, identity_scope, turn_id,
          agent_registration_id, connector_installation_id, native_session_id,
          native_turn_id, project_id, deletion_generation, source_generation,
          status, created_at_ms)
       VALUES ('operation-legacy', 'source', ?, 'LEGACY_UNSCOPED', NULL,
               'registration-legacy', 'installation-legacy', 'session-legacy',
               NULL, 'project-legacy', 2, 4, 'pending', 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_lifecycle_participant_results
         (operation_id, participant_name, participant_order, status, attempts,
          next_retry_at_ms, last_error_code, completed_at_ms, failed_at_ms)
       VALUES ('operation-legacy', 'legacy-owner', 0, 'pending', 1,
               2, 'RETRYABLE_LEGACY_FAILURE', NULL, NULL)`,
    );
    const applied: string[] = [];
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'legacy-owner',
          propagateSourceDeletion: () => {
            throw new Error('legacy work must not be assigned an invented ConnectorTurn');
          },
          propagateLegacySourceDeletion: (deletion) =>
            applied.push(
              `${deletion.agentRegistrationId}:${deletion.nativeSessionId}:${deletion.sourceGeneration}`,
            ),
        },
      ],
      { currentSourceGeneration: () => null },
      TEST_DELETION_RETRY_POLICY,
    );

    expect(dataLifecycle.resumePendingDeletions(2)).toEqual({
      attemptedOperations: 1,
      terminalFailures: [],
    });
    expect(applied).toEqual(['registration-legacy:session-legacy:4']);
    expect(
      db.get<{ status: string }>(
        "SELECT status FROM dl_lifecycle_operations WHERE operation_id = 'operation-legacy'",
      ),
    ).toEqual({ status: 'completed' });
  });

  it('ends a repeatedly failing deletion honestly and blocks later owners without retrying forever', () => {
    let failing = true;
    const completed: string[] = [];
    const boundedPolicy = { maxAttempts: 2, delayMs: () => 10 } as const;
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'first-owner',
          propagateSourceDeletion: () => completed.push('first'),
          propagateLegacySourceDeletion: () => undefined,
        },
        {
          participantName: 'failing-owner',
          propagateSourceDeletion: () => {
            if (failing) {
              throw new Error('persistent owner failure');
            }
            completed.push('recovered');
          },
          propagateLegacySourceDeletion: () => undefined,
        },
        {
          participantName: 'later-owner',
          propagateSourceDeletion: () => completed.push('later'),
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => 4 },
      boundedPolicy,
    );
    const identity = {
      turnId: 'canonical-turn-terminal-failure',
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-terminal-failure',
      projectId: 'project-1',
    };

    expect(dataLifecycle.requestDeleteSource(identity)).toMatchObject({
      status: 'pending',
      completed: false,
    });
    const terminal = dataLifecycle.resumePendingDeletions(Date.now() + 1_000);

    expect(terminal.attemptedOperations).toBe(1);
    expect(terminal.terminalFailures).toEqual([
      expect.objectContaining({
        participantName: 'failing-owner',
        errorCode: 'Error',
        attempts: 2,
      }),
    ]);
    expect(completed).toEqual(['first']);
    expect(
      db.all<{
        participant_name: string;
        status: string;
        attempts: number;
        next_retry_at_ms: number | null;
      }>(
        `SELECT participant_name, status, attempts, next_retry_at_ms
         FROM dl_lifecycle_participant_results ORDER BY participant_order`,
      ),
    ).toEqual([
      {
        participant_name: 'first-owner',
        status: 'completed',
        attempts: 0,
        next_retry_at_ms: null,
      },
      {
        participant_name: 'failing-owner',
        status: 'failed',
        attempts: 2,
        next_retry_at_ms: null,
      },
      {
        participant_name: 'later-owner',
        status: 'blocked',
        attempts: 0,
        next_retry_at_ms: null,
      },
    ]);
    expect(dataLifecycle.resumePendingDeletions(Date.now() + 1_000_000)).toEqual({
      attemptedOperations: 0,
      terminalFailures: [],
    });
    expect(dataLifecycle.failedDeletionOperations()).toEqual(terminal.terminalFailures);
    expect(dataLifecycle.purgeCompletedDeletionOperations()).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);

    // A deliberate new delete request is the repair path. It creates a new
    // generation; it does not silently revive the exhausted operation.
    failing = false;
    expect(dataLifecycle.requestDeleteSource(identity)).toMatchObject({
      generation: 2,
      status: 'completed',
      completed: true,
    });
    expect(completed).toEqual(['first', 'first', 'recovered', 'later']);
    expect(dataLifecycle.failedDeletionOperations()).toEqual([]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);
    expect(
      db.get<{ generation: number }>('SELECT generation FROM dl_deletion_tombstones'),
    ).toEqual({ generation: 2 });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(1);
  });

  it('replays completed tombstones through owners after restore reintroduces older rows', () => {
    const applied: number[] = [];
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'source-evidence',
          propagateSourceDeletion: (deletion) => applied.push(deletion.sourceGeneration),
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => 7 },
      TEST_DELETION_RETRY_POLICY,
    );
    dataLifecycle.requestDeleteSource({
      turnId: 'canonical-turn-1',
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      projectId: 'project-1',
    });
    expect(applied).toEqual([7]);

    // A staged restore can contain older rows even though the archived
    // participant receipt says completed. Projection must run again.
    dataLifecycle.replayDeletionBarriers();
    expect(applied).toEqual([7, 7]);
  });

  it('purges completed operational receipts while retaining the tombstone barrier', () => {
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'owner',
          propagateSourceDeletion: () => undefined,
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => 3 },
      TEST_DELETION_RETRY_POLICY,
    );
    dataLifecycle.requestDeleteSource({
      turnId: 'canonical-turn-purge',
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-purge',
      projectId: 'project-1',
    });

    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(1);
    expect(dataLifecycle.purgeCompletedDeletionOperations()).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_participant_results')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);
  });

  it('replays more tombstones than one restore batch without an arbitrary cutoff', () => {
    const count = 101;
    db.transaction(() => {
      for (let index = 0; index < count; index += 1) {
        const targetKey = [
          `turn-${index}`,
          'registration-1',
          'installation-1',
          'session-1',
          `native-turn-${index}`,
          'project-1',
        ].join('\u0000');
        db.run(
          `INSERT INTO dl_deletion_generations
             (target_type, target_key, generation, updated_at_ms)
           VALUES ('source', ?, 1, 1)`,
          targetKey,
        );
        db.run(
          `INSERT INTO dl_deletion_tombstones
             (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
           VALUES (?, 'source', ?, 1, 0, 1)`,
          `tombstone-${index}`,
          targetKey,
        );
      }
    });
    let applied = 0;
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'owner',
          propagateSourceDeletion: () => {
            applied += 1;
          },
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => null },
      TEST_DELETION_RETRY_POLICY,
    );

    dataLifecycle.replayDeletionBarriers();

    expect(applied).toBe(count);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(count);
  });

  it('projects a legacy two-part Tombstone through owners instead of dropping it', () => {
    const targetKey = 'registration-legacy\u0000session-legacy';
    db.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 2, 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES ('legacy-tombstone', 'source', ?, 2, 4, 1)`,
      targetKey,
    );
    const applied: string[] = [];
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'legacy-owner',
          propagateSourceDeletion: () => undefined,
          propagateLegacySourceDeletion: (deletion) =>
            applied.push(
              `${deletion.agentRegistrationId}:${deletion.nativeSessionId}:${deletion.sourceGeneration}`,
            ),
        },
      ],
      { currentSourceGeneration: () => null },
      TEST_DELETION_RETRY_POLICY,
    );

    dataLifecycle.replayDeletionBarriers();

    expect(applied).toEqual(['registration-legacy:session-legacy:4']);
  });
});
