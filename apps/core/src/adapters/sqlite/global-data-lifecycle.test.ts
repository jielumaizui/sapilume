import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ActivityLog } from '../../support/activity-log.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-lifecycle-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database));
  const sourceEvidence = new SourceEvidence(
    new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)),
    dataLifecycle,
  );
  dataLifecycle.attachSourceDeletion({
    participants: [sourceEvidence],
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  const coordinator = new SourceDeletionCommandCoordinator({
    transact: <T>(operation: () => T) => database.transaction(operation),
    dataLifecycle,
    sourceEvidence,
    activitySupport: {
      transact: <T>(operation: () => T) => database.transaction(operation),
      activityLog: new ActivityLog(database),
      needsAttention: new NeedsAttention(database),
    },
  });
  return { database, dataLifecycle, sourceEvidence, coordinator };
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global DataLifecycle owner', () => {
  it('matches Project-free grants and revokes them through one permission epoch', () => {
    const { database, dataLifecycle } = harness();
    expect(dataLifecycle.listUseOverviews().map(({ useKind, generation, grants }) => ({
      useKind,
      generation,
      grants: grants.length,
    }))).toEqual([
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 0, grants: 0 },
      { useKind: 'NEW_FILE_IMPORT', generation: 0, grants: 0 },
      { useKind: 'MODEL_PROCESSING', generation: 0, grants: 0 },
      { useKind: 'CONTEXT_DELIVERY', generation: 0, grants: 0 },
    ]);
    const granted = dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      operationId: 'operation-1',
      processingLocation: 'REMOTE',
      providerId: 'provider-1',
      profileGeneration: 2,
    });
    expect(dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      scope: {
        userId: 'user-1',
        agentRegistrationId: null,
        sourceId: null,
        operationId: 'operation-1',
        processingLocation: 'REMOTE',
        providerId: 'provider-1',
        profileGeneration: 2,
      },
    })).toMatchObject({ eligible: true, generation: 1, matchedPermissionIds: [granted.permissionId] });

    expect(dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: 'user-1',
      operationId: 'operation-1',
      processingLocation: 'REMOTE',
      providerId: 'provider-1',
      profileGeneration: 2,
    })).toEqual(granted);
    expect(dataLifecycle.listUseOverviews().find(
      (overview) => overview.useKind === 'MODEL_PROCESSING',
    )?.generation).toBe(1);

    for (const scope of [
      { operationId: 'other-operation', processingLocation: 'REMOTE', providerId: 'provider-1', profileGeneration: 2 },
      { operationId: 'operation-1', processingLocation: 'LOCAL', providerId: 'provider-1', profileGeneration: 2 },
      { operationId: 'operation-1', processingLocation: 'REMOTE', providerId: 'provider-2', profileGeneration: 2 },
      { operationId: 'operation-1', processingLocation: 'REMOTE', providerId: 'provider-1', profileGeneration: 3 },
    ] as const) {
      expect(dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        scope: {
          userId: 'user-1',
          agentRegistrationId: null,
          sourceId: null,
          ...scope,
        },
      }), JSON.stringify(scope)).toMatchObject({
        eligible: false,
        generation: 1,
        matchedPermissionIds: [],
      });
    }

    expect(dataLifecycle.revokeGrant(granted.permissionId)).toMatchObject({ state: 'revoked', generation: 2 });
    expect(dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      scope: {
        userId: 'user-1',
        agentRegistrationId: null,
        sourceId: null,
        operationId: 'operation-1',
        processingLocation: 'REMOTE',
        providerId: 'provider-1',
        profileGeneration: 2,
      },
    })).toMatchObject({ eligible: false, generation: 2, matchedPermissionIds: [] });
    expect(database.get(
      `SELECT operation_kind, data_use_kind, status, permission_generation
       FROM dl_lifecycle_operations`,
    )).toEqual({
      operation_kind: 'REVOKE_DATA_USE',
      data_use_kind: 'MODEL_PROCESSING',
      status: 'COMPLETED',
      permission_generation: 2,
    });
  });

  it('atomically makes Source content unreadable and keeps Cognition untouched', () => {
    const { database, sourceEvidence, coordinator } = harness();
    const text = 'durable source';
    const imported = sourceEvidence.ingestFile({
      importRequestId: 'import-1',
      fileOriginId: 'origin-1',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'source.md',
      permissionGeneration: 1,
      originalSha256: sha256(text),
      canonicalSha256: sha256(text),
      canonicalText: text,
      receivedAtMs: 1,
    });
    database.run(`INSERT INTO cg_cognitions VALUES ('cognition-1', NULL, 'ACTIVE', 1)`);
    database.exec(`
      CREATE TRIGGER reject_cognition_update BEFORE UPDATE ON cg_cognitions
      BEGIN SELECT RAISE(ABORT, 'default deletion wrote Cognition'); END;
      CREATE TRIGGER reject_cognition_delete BEFORE DELETE ON cg_cognitions
      BEGIN SELECT RAISE(ABORT, 'default deletion wrote Cognition'); END;
    `);

    const result = coordinator.request({
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    });

    expect(result).toMatchObject({ completed: true, status: 'completed', sourceGeneration: 2 });
    expect(sourceEvidence.inspectSource(imported.sourceId)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED', sourceGeneration: 2 },
    });
    expect(database.get(`SELECT cognition_id, lifecycle_state FROM cg_cognitions`)).toEqual({
      cognition_id: 'cognition-1',
      lifecycle_state: 'ACTIVE',
    });
    expect(database.get(
      `SELECT target_key, generation, source_generation FROM dl_deletion_tombstones`,
    )).toEqual({ target_key: imported.sourceId, generation: 1, source_generation: 2 });
  });

  it('rolls Source unreadability back when the deletion barrier cannot commit', () => {
    const { database, sourceEvidence, coordinator } = harness();
    const text = 'rollback source';
    const imported = sourceEvidence.ingestFile({
      importRequestId: 'import-rollback',
      fileOriginId: 'origin-rollback',
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: 'rollback.md',
      permissionGeneration: 1,
      originalSha256: sha256(text),
      canonicalSha256: sha256(text),
      canonicalText: text,
      receivedAtMs: 1,
    });
    database.exec(`
      CREATE TRIGGER reject_tombstone BEFORE INSERT ON dl_deletion_tombstones
      BEGIN SELECT RAISE(ABORT, 'synthetic tombstone failure'); END;
    `);

    expect(() => coordinator.request({
      sourceId: imported.sourceId,
      expectedSourceGeneration: 1,
    })).toThrow('synthetic tombstone failure');
    expect(sourceEvidence.inspectSource(imported.sourceId)).toMatchObject({
      source: { lifecycleState: 'ACTIVE', sourceGeneration: 1 },
    });
    expect(database.get<{ count: number }>(
      `SELECT count(*) AS count FROM dl_deletion_tombstones`,
    )?.count).toBe(0);
  });
});
