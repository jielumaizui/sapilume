import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { UserControl } from './user-control.js';
import { CODEX_AGENT_TYPE } from './agent-catalog.js';

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

describe('UserControl local agent bindings', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-bindings-'));
    directories.push(dir);
    db = openDatabase(join(dir, 'test.db'), 5000);
    databases.push(db);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
  });

  afterEach(() => {
    runAllCleanups('agent binding fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => database.close()),
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
    ]);
  });

  function registeredAgentId(): string {
    return userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled').agentRegistrationId;
  }

  function bindingInput(agentRegistrationId: string) {
    return {
      agentRegistrationId,
      agentInstallationId: 'codex-installation-1',
      keychainAccount: `binding-${agentRegistrationId}`,
      secretHash: 'a'.repeat(64),
      observedPluginDefinitionDigest: null,
    };
  }

  it('creates binding metadata with a stable id and persists it', () => {
    const registrationId = registeredAgentId();

    const binding = userControl.createLocalAgentBinding(bindingInput(registrationId));

    expect(binding).toMatchObject({
      agentRegistrationId: registrationId,
      agentInstallationId: 'codex-installation-1',
      status: 'active',
    });
    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.getActiveLocalAgentBinding(registrationId)).toEqual(binding);
  });

  it('refuses a second active binding for the same registration', () => {
    const registrationId = registeredAgentId();
    userControl.createLocalAgentBinding(bindingInput(registrationId));

    expect(() => userControl.createLocalAgentBinding(bindingInput(registrationId))).toThrowError(/already has an active/);
    expect(thrownBy(() => userControl.createLocalAgentBinding(bindingInput(registrationId)))).toMatchObject({
      code: 'AGENT_BINDING_ACTIVE_EXISTS',
    });
  });

  it('persists the exact plugin definition observed by a successful Hook handshake', () => {
    const registrationId = registeredAgentId();
    const binding = userControl.createLocalAgentBinding(bindingInput(registrationId));

    const observed = userControl.observeLocalAgentBindingPluginDefinition(binding.bindingId, 'sha256:plugin-definition-1');

    expect(observed.observedPluginDefinitionDigest).toBe('sha256:plugin-definition-1');
    expect(userControl.getActiveLocalAgentBinding(registrationId)).toEqual(observed);
  });

  it('revokes a binding and allows a fresh one after revocation', () => {
    const registrationId = registeredAgentId();
    const binding = userControl.createLocalAgentBinding(bindingInput(registrationId));

    const revoked = userControl.revokeLocalAgentBinding(binding.bindingId);
    expect(revoked.status).toBe('revoked');
    expect(userControl.getActiveLocalAgentBinding(registrationId)).toBeNull();

    const fresh = userControl.createLocalAgentBinding({
      ...bindingInput(registrationId),
      agentInstallationId: 'codex-installation-2',
    });
    expect(fresh.status).toBe('active');
    expect(fresh.bindingId).not.toBe(binding.bindingId);
  });

  it('treats revoking an already-revoked binding as an idempotent no-op', () => {
    const registrationId = registeredAgentId();
    const binding = userControl.createLocalAgentBinding(bindingInput(registrationId));
    userControl.revokeLocalAgentBinding(binding.bindingId);

    const again = userControl.revokeLocalAgentBinding(binding.bindingId);
    expect(again.status).toBe('revoked');
  });

  it('enforces the single-active-binding invariant at the database boundary', () => {
    const registrationId = registeredAgentId();
    userControl.createLocalAgentBinding(bindingInput(registrationId));

    expect(() =>
      db.run(
        `INSERT INTO uc_local_agent_bindings
           (binding_id, agent_registration_id, agent_installation_id, keychain_account, secret_hash, status, created_at_ms)
         VALUES ('other', ?, 'codex-installation-2', 'account-2', 'hash', 'active', 1)`,
        registrationId,
      ),
    ).toThrow(/UNIQUE/);
  });
});
