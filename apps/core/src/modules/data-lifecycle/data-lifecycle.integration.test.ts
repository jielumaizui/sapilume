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

describe('DataLifecycle data use permissions', () => {
  let dir: string;
  let db: SqliteDatabase;
  let dataLifecycle: DataLifecycle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-data-lifecycle-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('denies both F0 data uses by default', () => {
    expect(dataLifecycle.getPermissions()).toEqual([
      { useKind: 'NEW_CONVERSATION_CAPTURE', state: 'revoked', generation: 1 },
      { useKind: 'CONTEXT_DELIVERY', state: 'revoked', generation: 1 },
    ]);
    expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual({
      eligible: false,
      generation: 1,
    });
    expect(dataLifecycle.checkEligibility('CONTEXT_DELIVERY')).toEqual({
      eligible: false,
      generation: 1,
    });
  });

  it('grants and revokes each use independently with its own generation', () => {
    const granted = dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    expect(granted).toEqual({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      state: 'granted',
      generation: 2,
    });
    expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual({
      eligible: true,
      generation: 2,
    });

    // The other use is untouched: independent state and generation.
    expect(dataLifecycle.checkEligibility('CONTEXT_DELIVERY')).toEqual({
      eligible: false,
      generation: 1,
    });

    const revoked = dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');
    expect(revoked).toEqual({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      state: 'revoked',
      generation: 3,
    });
    expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual({
      eligible: false,
      generation: 3,
    });
  });

  it('covers all four capture/context combinations', () => {
    const expectCombination = (
      capture: { eligible: boolean; generation: number },
      context: { eligible: boolean; generation: number },
    ) => {
      expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual(capture);
      expect(dataLifecycle.checkEligibility('CONTEXT_DELIVERY')).toEqual(context);
    };

    expectCombination({ eligible: false, generation: 1 }, { eligible: false, generation: 1 });

    dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    expectCombination({ eligible: true, generation: 2 }, { eligible: false, generation: 1 });

    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    expectCombination({ eligible: true, generation: 2 }, { eligible: true, generation: 2 });

    dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');
    expectCombination({ eligible: false, generation: 3 }, { eligible: true, generation: 2 });
  });

  it('treats repeated grants and revokes as idempotent without bumping the generation', () => {
    expect(dataLifecycle.grantUse('CONTEXT_DELIVERY').generation).toBe(2);
    expect(dataLifecycle.grantUse('CONTEXT_DELIVERY')).toEqual({
      useKind: 'CONTEXT_DELIVERY',
      state: 'granted',
      generation: 2,
    });
    expect(dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE')).toEqual({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      state: 'revoked',
      generation: 1,
    });
  });

  it('applies revocation prospectively: new eligibility checks fail immediately', () => {
    dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    const grantedEpoch = dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE');
    expect(grantedEpoch).toEqual({ eligible: true, generation: 2 });

    dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');

    // A consumer that snapshot the granted epoch can detect the revocation by
    // comparing generations; fresh checks are denied.
    const now = dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE');
    expect(now.eligible).toBe(false);
    expect(now.generation).toBeGreaterThan(grantedEpoch.generation);
  });

  it('persists permission state across repository reloads', () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(reloaded.checkEligibility('CONTEXT_DELIVERY')).toEqual({
      eligible: true,
      generation: 2,
    });
  });

  it('fails closed on a missing permission row instead of inventing a default', () => {
    db.run("DELETE FROM dl_data_use_permissions WHERE use_kind = 'CONTEXT_DELIVERY'");

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(thrownBy(() => reloaded.checkEligibility('CONTEXT_DELIVERY'))).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
    expect(thrownBy(() => reloaded.getPermissions())).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
    expect(thrownBy(() => reloaded.grantUse('CONTEXT_DELIVERY'))).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
  });

  it('fails closed on an unknown persisted state', () => {
    db.exec('PRAGMA foreign_keys = OFF');
    db.run("ALTER TABLE dl_data_use_permissions RENAME TO dl_data_use_permissions_plain");
    db.exec(`
      CREATE TABLE dl_data_use_permissions (
        use_kind TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )
    `);
    db.run(
      `INSERT INTO dl_data_use_permissions (use_kind, state, generation, updated_at_ms)
       VALUES ('NEW_CONVERSATION_CAPTURE', 'sometimes', 1, 1),
              ('CONTEXT_DELIVERY', 'revoked', 1, 1)`,
    );

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(thrownBy(() => reloaded.checkEligibility('NEW_CONVERSATION_CAPTURE'))).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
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
