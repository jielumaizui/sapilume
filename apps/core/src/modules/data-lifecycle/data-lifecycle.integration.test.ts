import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { ConversationIdentity } from '../connector-turn/connector-turn-contract.js';
import {
  DataLifecycle,
  type DeletionTerminalFailure,
  type LifecycleOperation,
  type LifecycleParticipant,
} from './data-lifecycle.js';

const TEST_DELETION_RETRY_POLICY = { maxAttempts: 5, delayMs: () => 1 } as const;
const TEST_CLAIM_LEASE_MS = 30_000;

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

function fakeParticipant(
  participantId: string,
  apply: (operation: LifecycleOperation) => void,
  supports: (operation: LifecycleOperation) => boolean = () => true,
): LifecycleParticipant {
  return {
    participantId,
    supports,
    apply: (operation) => {
      apply(operation);
      return { outcome: 'APPLIED' as const };
    },
  };
}

describe('DataLifecycle scoped grants and lifecycle', () => {
  let dir: string;
  let db: SqliteDatabase;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let userId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-data-lifecycle-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
    );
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

  function attach(
    participants: LifecycleParticipant[],
    options: {
      claimLeaseMs?: number;
      onTerminalFailure?: (failure: DeletionTerminalFailure) => void;
    } = {},
  ): void {
    dataLifecycle.attachLifecycle({
      participants,
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: options.claimLeaseMs ?? TEST_CLAIM_LEASE_MS,
      ...(options.onTerminalFailure !== undefined
        ? { onTerminalFailure: options.onTerminalFailure }
        : {}),
    });
  }

  /** Seeds a RESOLVED conversation source exactly as a committed capture leaves it. */
  function seedConversationSource(
    sourceId: string,
    identity: ConversationIdentity,
    sourceGeneration = 1,
  ): void {
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES (?, 'Project', 1, 1)
       ON CONFLICT (project_id) DO NOTHING`,
      identity.projectId,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
       VALUES (?, 'codex', 'primary', 1, 1)
       ON CONFLICT (agent_registration_id) DO NOTHING`,
      identity.agentRegistrationId,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms)
       VALUES (?, ?, ?, ?, ?, 1, ?, 'EXACT', 2, 0, 'OPEN', 1)`,
      identity.turnId,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
      identity.projectId,
    );
    db.run(
      `INSERT INTO se_sources
         (source_id, source_kind, source_key, project_id, project_status,
          source_generation, created_at_ms)
       VALUES (?, 'AGENT_CONVERSATION', ?, ?, 'RESOLVED', ?, 1)`,
      sourceId,
      [
        identity.turnId,
        identity.agentRegistrationId,
        identity.connectorInstallationId,
        identity.nativeSessionId,
        identity.nativeTurnId,
        identity.projectId,
      ].join('\u0000'),
      identity.projectId,
      sourceGeneration,
    );
    db.run(
      `INSERT INTO se_conversation_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      sourceId,
      identity.turnId,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
    );
  }

  const identityA = (): ConversationIdentity => ({
    turnId: 'turn-a',
    agentRegistrationId: 'registration-1',
    connectorInstallationId: 'installation-1',
    nativeSessionId: 'session-1',
    nativeTurnId: 'native-turn-a',
    projectId: 'project-1',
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

  it('commits the barrier and drives a SOURCE_ID delete through its participants in order', () => {
    const applied: string[] = [];
    attach([
      fakeParticipant('first-owner', () => applied.push('first')),
      fakeParticipant('second-owner', (operation) => {
        expect(operation).toMatchObject({
          operationKind: 'DELETE_SOURCE',
          targetIdentityKind: 'SOURCE_ID',
          sourceId: 'source-a',
          targetKey: 'source-a',
          deletionGeneration: 1,
          sourceGeneration: 4,
        });
        applied.push('second');
      }),
    ]);
    seedConversationSource('source-a', identityA(), 4);

    const result = dataLifecycle.requestDeleteSource('source-a');

    expect(result).toMatchObject({ generation: 1, sourceGeneration: 4, completed: true });
    expect(applied).toEqual(['first', 'second']);
    const compositeKey = [
      'turn-a', 'registration-1', 'installation-1', 'session-1', 'native-turn-a', 'project-1',
    ].join('\u0000');
    expect(
      db.get<{ target_key: string; generation: number }>(
        "SELECT target_key, generation FROM dl_deletion_tombstones WHERE target_type = 'source'",
      ),
    ).toEqual({ target_key: compositeKey, generation: 1 });
    expect(
      db.get<{
        operation_kind: string;
        target_identity_kind: string;
        target_key: string;
        source_id: string | null;
        status: string;
      }>(
        `SELECT operation_kind, target_identity_kind, target_key, source_id, status
         FROM dl_lifecycle_operations`,
      ),
    ).toEqual({
      operation_kind: 'DELETE_SOURCE',
      target_identity_kind: 'SOURCE_ID',
      target_key: 'source-a',
      source_id: 'source-a',
      status: 'completed',
    });
    expect(
      db.all<{ participant_name: string; status: string; claim_token: string | null }>(
        `SELECT participant_name, status, claim_token
         FROM dl_lifecycle_participant_results ORDER BY participant_order`,
      ),
    ).toEqual([
      { participant_name: 'first-owner', status: 'completed', claim_token: null },
      { participant_name: 'second-owner', status: 'completed', claim_token: null },
    ]);
    // The read side fails closed from the barrier commit on.
    expect(dataLifecycle.deletionBarrierFor('source', compositeKey)).toEqual({
      generation: 1,
      sourceGeneration: 4,
    });
    // A browser confirmation is tied to the previewed generation. While the
    // first deletion's physical participant still owns this source, a stale
    // second confirmation cannot create a competing tombstone operation.
    expect(thrownBy(() => dataLifecycle.requestDeleteSource('source-a', 4))).toMatchObject({
      code: 'SOURCE_DELETION_TARGET_STALE',
    });
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n,
    ).toBe(1);
  });

  it('rejects unknown sources but gives a manual file its own SOURCE_ID barrier', () => {
    const applied: LifecycleOperation[] = [];
    attach([fakeParticipant('owner', (operation) => applied.push(operation))]);
    seedConversationSource('source-a', identityA());
    db.run(
      `INSERT INTO se_sources
         (source_id, source_kind, source_key, project_id, project_status,
          source_generation, created_at_ms)
       VALUES ('source-file', 'MANUAL_FILE', 'file-digest', 'project-1', 'RESOLVED', 1, 1)`,
    );

    expect(thrownBy(() => dataLifecycle.requestDeleteSource('source-missing'))).toMatchObject({
      code: 'SOURCE_DELETION_TARGET_UNKNOWN',
    });
    expect(dataLifecycle.requestDeleteSource('source-file')).toMatchObject({
      generation: 1,
      sourceGeneration: 1,
      completed: true,
    });
    expect(applied).toEqual([
      expect.objectContaining({
        operationKind: 'DELETE_SOURCE',
        targetIdentityKind: 'SOURCE_ID',
        sourceId: 'source-file',
        conversation: null,
      }),
    ]);
    expect(dataLifecycle.deletionBarrierFor('source', 'source-file')).toEqual({
      generation: 1,
      sourceGeneration: 1,
    });
  });

  it('durably resumes only the unfinished deletion participants after a restart', async () => {
    const completed: string[] = [];
    attach([
      fakeParticipant('inbox', () => completed.push('inbox')),
      fakeParticipant('source-evidence', () => {
        throw new Error('simulated crash between participants');
      }),
    ]);
    seedConversationSource('source-a', identityA(), 4);

    expect(dataLifecycle.requestDeleteSource('source-a').completed).toBe(false);
    expect(completed).toEqual(['inbox']);

    const resumed = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    resumed.attachLifecycle({
      participants: [
        fakeParticipant('inbox', () => completed.push('inbox-again')),
        fakeParticipant('source-evidence', (operation) => {
          if (operation.targetIdentityKind === 'SOURCE_ID') {
            completed.push(`source:${operation.sourceGeneration}`);
          }
        }),
      ],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: TEST_CLAIM_LEASE_MS,
    });
    const claims = resumed.claimDue(Date.now() + 1_000, 10);
    expect(claims).toHaveLength(1);
    await resumed.executeClaim(claims[0]!, new AbortController().signal);

    // Only the unfinished participant ran; the completed receipt was not re-driven.
    expect(completed).toEqual(['inbox', 'source:4']);
    expect(
      db.get<{ status: string }>(
        'SELECT status FROM dl_lifecycle_operations LIMIT 1',
      ),
    ).toEqual({ status: 'completed' });
  });

  it('recovers an expired maintenance lease on restart and rejects the stale token', async () => {
    const applied: string[] = [];
    let crashing = true;
    attach(
      [
        fakeParticipant('owner', () => {
          if (crashing) {
            throw new Error('simulated crash while the claim was held');
          }
          applied.push('applied');
        }),
      ],
      { claimLeaseMs: 1 },
    );
    seedConversationSource('source-a', identityA());

    // The inline request drive crashes mid-operation: one attempt is
    // recorded and the operation stays pending.
    expect(dataLifecycle.requestDeleteSource('source-a').completed).toBe(false);
    crashing = false;
    db.run(
      `UPDATE dl_lifecycle_participant_results SET next_retry_at_ms = 1
       WHERE status = 'pending'`,
    );

    const [claim] = dataLifecycle.claimDue(Date.now(), 10);
    expect(claim).toBeDefined();
    expect(
      db.get<{ claim_token: string | null }>(
        'SELECT claim_token FROM dl_lifecycle_participant_results LIMIT 1',
      )?.claim_token,
    ).toBe(claim?.claimToken);

    // Restart recovery recycles only the expired lease; the stale token can
    // no longer complete or fail the work, and the fresh claim executes once.
    expect(dataLifecycle.recoverExpiredClaims(Date.now() + 1_000)).toBe(1);
    expect(() =>
      dataLifecycle.failClaim(claim!, { errorCode: 'STALE_TOKEN' }),
    ).not.toThrow();
    expect(applied).toEqual([]);

    const [fresh] = dataLifecycle.claimDue(Date.now() + 1_000, 10);
    await dataLifecycle.executeClaim(fresh!, new AbortController().signal);
    expect(applied).toEqual(['applied']);
    expect(
      db.get<{ status: string }>('SELECT status FROM dl_lifecycle_operations LIMIT 1'),
    ).toEqual({ status: 'completed' });
  });

  it('does not commit a duplicate when the same claim executes twice', async () => {
    let applications = 0;
    let crashing = true;
    attach([
      fakeParticipant('owner', () => {
        if (crashing) {
          throw new Error('leave pending for the lane');
        }
        applications += 1;
      }),
    ]);
    seedConversationSource('source-a', identityA());
    expect(dataLifecycle.requestDeleteSource('source-a').completed).toBe(false);
    crashing = false;

    const [claim] = dataLifecycle.claimDue(Date.now() + 1_000, 10);
    await dataLifecycle.executeClaim(claim!, new AbortController().signal);
    expect(applications).toBe(1);

    await expect(
      dataLifecycle.executeClaim(claim!, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'DATA_LIFECYCLE_STATE_CORRUPT' });
    expect(applications).toBe(1);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM dl_lifecycle_participant_results WHERE status = 'completed'",
      )?.n,
    ).toBe(1);
  });

  it('ends a repeatedly failing deletion honestly and blocks later owners without retrying forever', async () => {
    let failing = true;
    const completed: string[] = [];
    const terminalFailures: DeletionTerminalFailure[] = [];
    const boundedPolicy = { maxAttempts: 2, delayMs: () => 10 } as const;
    dataLifecycle.attachLifecycle({
      participants: [
        fakeParticipant('first-owner', () => completed.push('first')),
        fakeParticipant('failing-owner', () => {
          if (failing) {
            throw new Error('persistent owner failure');
          }
          completed.push('recovered');
        }),
        fakeParticipant('later-owner', () => completed.push('later')),
      ],
      sourceResolution: sourceEvidence,
      retryPolicy: boundedPolicy,
      claimLeaseMs: TEST_CLAIM_LEASE_MS,
      onTerminalFailure: (failure) => terminalFailures.push(failure),
    });
    seedConversationSource('source-a', identityA(), 4);

    const requested = dataLifecycle.requestDeleteSource('source-a');
    expect(requested).toMatchObject({
      status: 'pending',
      completed: false,
    });

    // The inline drive already recorded attempt one. The lane drives the
    // claimed work once more: the second failure exhausts the bound and
    // blocks the later owner without undoing the barrier.
    const [claim] = dataLifecycle.claimDue(Date.now() + 1_000_000, 10);
    expect(claim).toBeDefined();
    await expect(
      dataLifecycle.executeClaim(claim!, new AbortController().signal),
    ).rejects.toThrow('persistent owner failure');
    dataLifecycle.failClaim(claim!, { errorCode: 'Error' });

    expect(completed).toEqual(['first']);
    expect(terminalFailures).toEqual([
      expect.objectContaining({
        participantName: 'failing-owner',
        errorCode: 'Error',
        attempts: 2,
      }),
    ]);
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
      { participant_name: 'first-owner', status: 'completed', attempts: 0, next_retry_at_ms: null },
      { participant_name: 'failing-owner', status: 'failed', attempts: 2, next_retry_at_ms: null },
      { participant_name: 'later-owner', status: 'blocked', attempts: 0, next_retry_at_ms: null },
    ]);
    expect(dataLifecycle.claimDue(Date.now() + 1_000_000, 10)).toEqual([]);
    expect(dataLifecycle.failedDeletionOperations()).toEqual(terminalFailures);
    expect(dataLifecycle.purgeCompletedLifecycleOperations()).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);

    // Normal DELETE stays strict after a Tombstone exists: retry has to name
    // the failed operation, so it cannot mint a second generation or rerun
    // already-completed owner effects.
    failing = false;
    expect(thrownBy(() => dataLifecycle.requestDeleteSource('source-a'))).toMatchObject({
      code: 'SOURCE_DELETION_TARGET_STALE',
    });
    expect(
      dataLifecycle.retryFailedSourceDeletion({
        operationId: requested.operationId,
        projectId: identityA().projectId,
        expectedDeletionGeneration: requested.generation,
      }),
    ).toMatchObject({
      operationId: requested.operationId,
      deletionGeneration: requested.generation,
      status: 'completed',
      completed: true,
    });
    expect(completed).toEqual(['first', 'recovered', 'later']);
    expect(dataLifecycle.failedDeletionOperations()).toEqual([]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);
    expect(
      db.get<{ generation: number }>('SELECT generation FROM dl_deletion_tombstones'),
    ).toEqual({ generation: requested.generation });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(1);
  });

  it('resumes migrated pre-ConnectorTurn deletion work through the legacy owner contract', async () => {
    const targetKey = ['registration-legacy', 'session-legacy'].join('\u0000');
    db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, operation_kind, target_identity_kind, target_type, target_key,
          source_id, data_use_kind, turn_id, agent_registration_id,
          connector_installation_id, native_session_id, native_turn_id, project_id,
          deletion_generation, source_generation, status, created_at_ms)
       VALUES ('operation-legacy', 'DELETE_SOURCE', 'LEGACY_UNSCOPED', 'source', ?,
               NULL, NULL, NULL, 'registration-legacy', 'installation-legacy',
               'session-legacy', NULL, 'project-legacy', 2, 4, 'pending', 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_lifecycle_participant_results
         (operation_id, participant_name, participant_order, status, attempts,
          next_retry_at_ms, last_error_code)
       VALUES ('operation-legacy', 'legacy-owner', 0, 'pending', 1, 2, 'RETRYABLE_LEGACY_FAILURE')`,
    );
    const applied: string[] = [];
    attach([
      fakeParticipant(
        'legacy-owner',
        (operation) => {
          if (operation.targetIdentityKind !== 'LEGACY_UNSCOPED') {
            throw new Error('legacy work must keep its legacy identity');
          }
          applied.push(
            `${operation.legacy.agentRegistrationId}:${operation.legacy.nativeSessionId}:${operation.sourceGeneration}`,
          );
        },
      ),
    ]);

    const claims = dataLifecycle.claimDue(2, 10);
    expect(claims).toHaveLength(1);
    await dataLifecycle.executeClaim(claims[0]!, new AbortController().signal);

    expect(applied).toEqual(['registration-legacy:session-legacy:4']);
    expect(
      db.get<{ status: string }>(
        "SELECT status FROM dl_lifecycle_operations WHERE operation_id = 'operation-legacy'",
      ),
    ).toEqual({ status: 'completed' });
  });

  it('replays completed tombstones through owners after restore reintroduces older rows', () => {
    const applied: number[] = [];
    attach([
      fakeParticipant('source-evidence', (operation) => {
        if (operation.operationKind === 'DELETE_SOURCE') {
          applied.push(operation.sourceGeneration);
        }
      }),
    ]);
    seedConversationSource('source-a', identityA(), 7);
    dataLifecycle.requestDeleteSource('source-a');
    expect(applied).toEqual([7]);

    // A staged restore can contain older rows even though the archived
    // participant receipt says completed. Projection must run again.
    dataLifecycle.replayDeletionBarriers();
    expect(applied).toEqual([7, 7]);
  });

  it('replays only deletion receipts when a due revoke receipt shares the staged database', async () => {
    const grant = dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId,
    });
    dataLifecycle.revokeGrant(grant.permissionId);
    const revokeOperation = db.get<{ operation_id: string; status: string }>(
      `SELECT operation_id, status
       FROM dl_lifecycle_operations
       WHERE operation_kind = 'REVOKE_USE'`,
    );
    expect(revokeOperation).toMatchObject({ status: 'pending' });
    if (revokeOperation === undefined) {
      throw new Error('revoking a grant must create its owner-local receipt');
    }

    let deletionApplications = 0;
    attach([
      fakeParticipant(
        'delete-owner',
        () => {
          deletionApplications += 1;
          if (deletionApplications === 1) {
            throw new Error('leave the deletion receipt pending for restore');
          }
        },
        (operation) => operation.operationKind === 'DELETE_SOURCE',
      ),
    ]);
    seedConversationSource('source-a', identityA());
    expect(dataLifecycle.requestDeleteSource('source-a').completed).toBe(false);
    // Both receipts are due. The restore projection must not claim the
    // prospective REVOKE_USE receipt just because it predates the delete.
    db.run(
      `UPDATE dl_lifecycle_participant_results
       SET next_retry_at_ms = 1
       WHERE status = 'pending'`,
    );
    dataLifecycle.replayDeletionBarriers();

    expect(
      db.get<{ status: string }>(
        'SELECT status FROM dl_lifecycle_operations WHERE operation_id = ?',
        revokeOperation.operation_id,
      ),
    ).toEqual({ status: 'pending' });
    expect(
      db.get<{ attempts: number }>(
        'SELECT attempts FROM dl_lifecycle_participant_results WHERE operation_id = ?',
        revokeOperation.operation_id,
      ),
    ).toEqual({ attempts: 0 });
    expect(deletionApplications).toBe(2);
    expect(
      dataLifecycle.checkEligibility({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        scope: captureScope(),
      }).eligible,
    ).toBe(false);

    const [claim] = dataLifecycle.claimDue(Date.now(), 1);
    expect(claim).toBeDefined();
    await dataLifecycle.executeClaim(claim as NonNullable<typeof claim>, new AbortController().signal);
    // The delete receipt stays queryable until explicit/retention cleanup;
    // this direct cleanup intentionally removes both completed operations.
    expect(dataLifecycle.purgeCompletedLifecycleOperations()).toBe(2);
  });

  it('replays a purged conversation delete through SOURCE_ID owners using the Tombstone mapping', () => {
    const applied: string[] = [];
    const sourceIdOnlyOwner = fakeParticipant(
      'source-id-only-owner',
      (operation) => {
        if (operation.operationKind !== 'DELETE_SOURCE' || operation.targetIdentityKind !== 'SOURCE_ID') {
          throw new Error('restore must use the SOURCE_ID participant graph');
        }
        expect(operation.sourceId).toBe('source-a');
        applied.push(operation.sourceId);
      },
      (operation) =>
        operation.operationKind === 'DELETE_SOURCE' &&
        operation.targetIdentityKind === 'SOURCE_ID',
    );
    attach([sourceIdOnlyOwner, sourceEvidence]);
    seedConversationSource('source-a', identityA(), 7);

    dataLifecycle.requestDeleteSource('source-a');
    expect(sourceEvidence.findSourceDeletionTarget('source-a')).toBeNull();
    expect(dataLifecycle.purgeCompletedLifecycleOperations()).toBe(1);

    const restored = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    restored.attachLifecycle({
      participants: [sourceIdOnlyOwner, sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: TEST_CLAIM_LEASE_MS,
    });
    restored.replayDeletionBarriers();

    // The original SOURCE_ID operation was intentionally purged. The
    // Tombstone's durable source_id is the only mapping the restore needs to
    // re-enter the full F1-10 participant graph without guessing.
    expect(applied).toEqual(['source-a', 'source-a']);
    expect(
      db.get<{ source_id: string | null }>(
        "SELECT source_id FROM dl_deletion_tombstones WHERE target_type = 'source'",
      ),
    ).toEqual({ source_id: 'source-a' });
  });

  it('resets a pending SOURCE_ID operation in place during restore replay instead of duplicating it', () => {
    const applied: string[] = [];
    attach([
      fakeParticipant('inbox', (operation) => applied.push(`inbox:${operation.operationId}`)),
      fakeParticipant('source-evidence', (operation) => {
        if (applied.length === 1) {
          throw new Error('leave the operation pending');
        }
        applied.push(`evidence:${operation.operationId}`);
      }),
    ]);
    seedConversationSource('source-a', identityA(), 5);
    expect(dataLifecycle.requestDeleteSource('source-a').completed).toBe(false);
    const pendingOperationId = db.get<{ operation_id: string }>(
      'SELECT operation_id FROM dl_lifecycle_operations',
    )?.operation_id;
    expect(pendingOperationId).toBeDefined();

    const restored = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    restored.attachLifecycle({
      participants: [
        fakeParticipant('inbox', (operation) => applied.push(`inbox-again:${operation.operationId}`)),
        fakeParticipant('source-evidence', (operation) => applied.push(`evidence:${operation.operationId}`)),
      ],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: TEST_CLAIM_LEASE_MS,
    });
    restored.replayDeletionBarriers();

    // The same operation row was reset and re-driven — never duplicated —
    // and its completed receipt remains available for bounded status reads.
    expect(applied).toEqual([
      `inbox:${pendingOperationId as string}`,
      `inbox-again:${pendingOperationId as string}`,
      `evidence:${pendingOperationId as string}`,
    ]);
    expect(
      db.all<{ operation_id: string }>('SELECT operation_id FROM dl_lifecycle_operations'),
    ).toEqual([{ operation_id: pendingOperationId }]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);
  });

  it('purges completed operational receipts while retaining the tombstone barrier', () => {
    attach([fakeParticipant('owner', () => undefined)]);
    seedConversationSource('source-a', identityA());
    dataLifecycle.requestDeleteSource('source-a');

    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(1);
    expect(dataLifecycle.purgeCompletedLifecycleOperations()).toBe(1);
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
    attach([fakeParticipant('owner', () => { applied += 1; })]);

    dataLifecycle.replayDeletionBarriers();

    expect(applied).toBe(count);
    // Every replayed source delete keeps a bounded completion receipt; this
    // proves the loop did not stop at its old one-batch boundary.
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(count);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(count);
  });

  it('projects a legacy two-part Tombstone through owners instead of dropping it', () => {
    const targetKey = ['registration-legacy', 'session-legacy'].join('\u0000');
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
    attach([
      fakeParticipant('legacy-owner', (operation) => {
        if (operation.targetIdentityKind === 'LEGACY_UNSCOPED') {
          applied.push(
            `${operation.legacy.agentRegistrationId}:${operation.legacy.nativeSessionId}:${operation.sourceGeneration}`,
          );
        }
      }),
    ]);

    dataLifecycle.replayDeletionBarriers();

    expect(applied).toEqual(['registration-legacy:session-legacy:4']);
  });
});
