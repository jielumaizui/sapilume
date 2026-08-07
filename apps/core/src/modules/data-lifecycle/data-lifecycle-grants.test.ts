import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DATA_USE_KINDS, type DataUseKind } from './data-lifecycle-contract.js';
import { DataLifecycle, DataUseGrantUnknown } from './data-lifecycle.js';
import { UserControl } from '../user-control/user-control.js';

const SCOPE_DEFAULTS = {
  agentRegistrationId: null,
  projectId: null,
  sourceId: null,
  operationId: null,
  processingLocation: null,
  providerId: null,
  profileGeneration: null,
} as const;

describe('DataLifecycle scoped data use grants', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let userId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-data-lifecycle-grants-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    userId = userControl.getState().userId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function eligibility(useKind: DataUseKind, scope: Partial<Parameters<DataLifecycle['checkEligibility']>[0]['scope']> = {}) {
    return dataLifecycle.checkEligibility({
      useKind,
      scope: { ...SCOPE_DEFAULTS, userId, ...scope },
    });
  }

  it('denies every F1 use kind by default with a per-use generation', () => {
    expect(DATA_USE_KINDS).toEqual([
      'NEW_CONVERSATION_CAPTURE',
      'CONTEXT_DELIVERY',
      'MANUAL_FILE_IMPORT',
      'COGNITION_MODEL_PROCESSING',
    ]);
    for (const useKind of DATA_USE_KINDS) {
      expect(eligibility(useKind)).toEqual({
        eligible: false,
        generation: 1,
        matchedPermissionIds: [],
        profileFingerprint: null,
      });
    }
  });

  it('matches a user-wide grant for any request scope of the same use kind', () => {
    const project = userControl.createProject('Alpha');
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId });
    expect(eligibility('NEW_CONVERSATION_CAPTURE')).toMatchObject({
      eligible: true,
      generation: 2,
    });
    expect(
      eligibility('NEW_CONVERSATION_CAPTURE', { projectId: project.projectId }),
    ).toMatchObject({ eligible: true });
    expect(
      eligibility('NEW_CONVERSATION_CAPTURE', {
        projectId: project.projectId,
        agentRegistrationId: 'agent-1',
      }),
    ).toMatchObject({ eligible: true });
    // Another use kind stays denied: grant matching never leaks across kinds.
    expect(eligibility('CONTEXT_DELIVERY')).toMatchObject({ eligible: false, generation: 1 });
  });

  it('matches a project-scoped grant only inside that Project', () => {
    const alpha = userControl.createProject('Alpha');
    const beta = userControl.createProject('Beta');
    dataLifecycle.grantScopedUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      projectId: alpha.projectId,
    });
    expect(eligibility('CONTEXT_DELIVERY', { projectId: alpha.projectId })).toMatchObject({
      eligible: true,
    });
    expect(eligibility('CONTEXT_DELIVERY', { projectId: beta.projectId })).toMatchObject({
      eligible: false,
    });
    // A request that carries no Project is not covered by a project grant.
    expect(eligibility('CONTEXT_DELIVERY')).toMatchObject({ eligible: false });
  });

  it('matches an agent-scoped grant only for that Agent', () => {
    dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId,
      agentRegistrationId: 'agent-1',
    });
    expect(eligibility('NEW_CONVERSATION_CAPTURE', { agentRegistrationId: 'agent-1' })).toMatchObject({
      eligible: true,
    });
    expect(eligibility('NEW_CONVERSATION_CAPTURE', { agentRegistrationId: 'agent-2' })).toMatchObject({
      eligible: false,
    });
  });

  it('matches an operation-scoped grant only for its own operation', () => {
    dataLifecycle.grantScopedUse({
      useKind: 'MANUAL_FILE_IMPORT',
      userId,
      operationId: 'import-operation-1',
    });
    expect(eligibility('MANUAL_FILE_IMPORT', { operationId: 'import-operation-1' })).toMatchObject({
      eligible: true,
    });
    expect(eligibility('MANUAL_FILE_IMPORT', { operationId: 'import-operation-2' })).toMatchObject({
      eligible: false,
    });
    expect(eligibility('MANUAL_FILE_IMPORT')).toMatchObject({ eligible: false });
  });

  it('requires an exact provider, location and profile generation match for model processing', () => {
    const grant = dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId,
      processingLocation: 'REMOTE',
      providerId: 'profile-1',
      profileGeneration: 3,
    });
    const remoteScope = {
      processingLocation: 'REMOTE' as const,
      providerId: 'profile-1',
      profileGeneration: 3,
    };
    expect(eligibility('COGNITION_MODEL_PROCESSING', remoteScope)).toMatchObject({
      eligible: true,
      matchedPermissionIds: [grant.permissionId],
    });
    // A profile edit bumps the profile generation: the old grant stops matching.
    expect(
      eligibility('COGNITION_MODEL_PROCESSING', { ...remoteScope, profileGeneration: 4 }),
    ).toMatchObject({ eligible: false, matchedPermissionIds: [] });
    // LOCAL -> REMOTE (or reverse) never inherits the old authorization.
    expect(
      eligibility('COGNITION_MODEL_PROCESSING', {
        ...remoteScope,
        processingLocation: 'LOCAL' as const,
      }),
    ).toMatchObject({ eligible: false });
    expect(
      eligibility('COGNITION_MODEL_PROCESSING', { ...remoteScope, providerId: 'profile-2' }),
    ).toMatchObject({ eligible: false });
  });

  it('returns matched grant ids and the profile fingerprint with eligibility', () => {
    const profileFingerprints = new Map([['profile-1', 'sha256:fingerprint-1']]);
    const lifecycle = new DataLifecycle(
      new SqliteDataLifecycleRepository(db),
      (providerId) => profileFingerprints.get(providerId) ?? null,
    );
    const grant = lifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId,
      providerId: 'profile-1',
      profileGeneration: 1,
      processingLocation: 'REMOTE',
    });
    const result = lifecycle.checkEligibility({
      useKind: 'COGNITION_MODEL_PROCESSING',
      scope: {
        ...SCOPE_DEFAULTS,
        userId,
        providerId: 'profile-1',
        profileGeneration: 1,
        processingLocation: 'REMOTE',
      },
    });
    expect(result).toEqual({
      eligible: true,
      generation: 2,
      matchedPermissionIds: [grant.permissionId],
      profileFingerprint: 'sha256:fingerprint-1',
    });
  });

  it('bumps the use-kind generation on grant-set changes only', () => {
    expect(eligibility('NEW_CONVERSATION_CAPTURE').generation).toBe(1);
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId });
    expect(eligibility('NEW_CONVERSATION_CAPTURE').generation).toBe(2);
    // Eligibility reads are not grant-set changes.
    expect(eligibility('NEW_CONVERSATION_CAPTURE').generation).toBe(2);
    const project = userControl.createProject('Alpha');
    dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId,
      projectId: project.projectId,
    });
    expect(eligibility('NEW_CONVERSATION_CAPTURE').generation).toBe(3);
    // The other use kinds keep their own independent epoch.
    expect(eligibility('CONTEXT_DELIVERY').generation).toBe(1);
  });

  it('treats an identical repeated grant as idempotent without bumping the generation', () => {
    const first = dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId });
    const second = dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId });
    expect(second.permissionId).toBe(first.permissionId);
    expect(eligibility('CONTEXT_DELIVERY').generation).toBe(2);
    expect(dataLifecycle.listUseOverviews().find((o) => o.useKind === 'CONTEXT_DELIVERY')?.grants)
      .toHaveLength(1);
  });

  it('revokes a grant prospectively: new checks deny with the bumped generation', () => {
    const grant = dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId });
    const claimed = eligibility('NEW_CONVERSATION_CAPTURE');
    expect(claimed).toMatchObject({ eligible: true, generation: 2 });

    const revoked = dataLifecycle.revokeGrant(grant.permissionId);
    expect(revoked.state).toBe('revoked');
    const after = eligibility('NEW_CONVERSATION_CAPTURE');
    expect(after).toEqual({
      eligible: false,
      generation: 3,
      matchedPermissionIds: [],
      profileFingerprint: null,
    });
    // The frozen snapshot belongs to an older epoch; nothing rewrites it.
    expect(after.generation).not.toBe(claimed.generation);

    // Revoking again is idempotent and does not bump the epoch.
    dataLifecycle.revokeGrant(grant.permissionId);
    expect(eligibility('NEW_CONVERSATION_CAPTURE').generation).toBe(3);
    // A fresh user-wide grant is a new authorization on a new epoch.
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId });
    expect(eligibility('NEW_CONVERSATION_CAPTURE')).toMatchObject({ eligible: true, generation: 4 });
  });

  it('records REVOKE_USE as a lifecycle operation with an owner receipt', () => {
    const project = userControl.createProject('Alpha');
    const grant = dataLifecycle.grantScopedUse({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      projectId: project.projectId,
    });

    dataLifecycle.revokeGrant(grant.permissionId);

    expect(
      db.get<{
        operation_kind: string;
        target_identity_kind: string;
        target_type: string;
        data_use_kind: string;
        permission_generation: number;
        status: string;
      }>(
        `SELECT operation_kind, target_identity_kind, target_type, data_use_kind,
                permission_generation, status
         FROM dl_lifecycle_operations WHERE operation_kind = 'REVOKE_USE'`,
      ),
    ).toEqual({
      operation_kind: 'REVOKE_USE',
      target_identity_kind: 'DATA_USE_SCOPE',
      target_type: 'data_use_scope',
      data_use_kind: 'CONTEXT_DELIVERY',
      permission_generation: 3,
      status: 'pending',
    });
    expect(
      db.get<{ participant_name: string; status: string }>(
        `SELECT participant_name, status FROM dl_lifecycle_participant_results
         WHERE operation_id = (
           SELECT operation_id FROM dl_lifecycle_operations WHERE operation_kind = 'REVOKE_USE'
         )`,
      ),
    ).toEqual({ participant_name: 'data-lifecycle', status: 'pending' });
  });

  it('rejects revoking an unknown grant', () => {
    expect(() => dataLifecycle.revokeGrant('missing-grant')).toThrow(DataUseGrantUnknown);
  });

  it('lists grants with their scope and generation for the browser read model', () => {
    const project = userControl.createProject('Alpha');
    const wide = dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId });
    const narrow = dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId,
      projectId: project.projectId,
    });
    const overviews = dataLifecycle.listUseOverviews();
    expect(overviews).toHaveLength(4);
    const capture = overviews.find((overview) => overview.useKind === 'NEW_CONVERSATION_CAPTURE');
    expect(capture?.generation).toBe(3);
    expect(capture?.grants.map((grant) => grant.permissionId).sort()).toEqual(
      [wide.permissionId, narrow.permissionId].sort(),
    );
    expect(
      capture?.grants.find((grant) => grant.permissionId === narrow.permissionId),
    ).toMatchObject({
      projectId: project.projectId,
      state: 'active',
      retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
    });
  });
});
