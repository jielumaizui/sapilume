import { randomUUID } from 'node:crypto';
import {
  AgentConnectionSchema,
  LocalAgentBindingSchema,
  UserControlStateSchema,
  type AgentConnection,
  type AgentConnectionPreference,
  type AgentInstanceKey,
  type LocalAgentBinding,
  type Locale,
  type OnboardingStep,
  type AgentTypeId,
} from '../../modules/user-control/user-control-contract.js';
import { UserControlStateCorrupt, type UserControlRepository, type UserControlState } from '../../modules/user-control/user-control.js';
import type { SqliteDatabase } from './database.js';

interface UserRow {
  user_id: string;
  locale: string | null;
  onboarding_step: string;
}

interface AgentConnectionRow {
  agent_registration_id: string;
  agent_type: string;
  agent_instance_key: string;
  preference: string | null;
}

interface LocalAgentBindingRow {
  binding_id: string;
  agent_registration_id: string;
  agent_installation_id: string;
  keychain_account: string;
  secret_hash: string;
  observed_plugin_definition_digest: string | null;
  status: string;
}

const USER_COLUMNS = 'user_id, locale, onboarding_step';
const AGENT_CONNECTION_COLUMNS = `
  r.agent_registration_id, r.agent_type, r.agent_instance_key, p.preference
`;
const BINDING_COLUMNS = `
  binding_id, agent_registration_id, agent_installation_id, keychain_account,
  secret_hash, observed_plugin_definition_digest, status
`;

/** SQLite adapter for UserControl; it only touches uc_* tables. */
export class SqliteUserControlRepository implements UserControlRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getOrCreate(): UserControlState {
    const existing = this.db.all<UserRow>(`SELECT ${USER_COLUMNS} FROM uc_users`);
    if (existing.length > 1) throw new UserControlStateCorrupt();
    if (existing[0] !== undefined) return this.toState(existing[0]);

    const userId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO uc_users
         (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
       VALUES (?, NULL, 'bookmark', ?, ?)`,
      userId,
      now,
      now,
    );
    return this.toState(this.db.get<UserRow>(`SELECT ${USER_COLUMNS} FROM uc_users WHERE user_id = ?`, userId));
  }

  chooseLocale(userId: string, locale: Locale): boolean {
    return this.db.run('UPDATE uc_users SET locale = ?, updated_at_ms = ? WHERE user_id = ?', locale, Date.now(), userId).changes === 1;
  }

  transitionOnboarding(userId: string, expectedStep: OnboardingStep, nextStep: OnboardingStep): boolean {
    return (
      this.db.run(
        `UPDATE uc_users SET onboarding_step = ?, updated_at_ms = ?
       WHERE user_id = ? AND onboarding_step = ?`,
        nextStep,
        Date.now(),
        userId,
        expectedStep,
      ).changes === 1
    );
  }

  completeOnboarding(userId: string, locale: Locale): boolean {
    return (
      this.db.run(
        `UPDATE uc_users SET locale = ?, onboarding_step = 'done', updated_at_ms = ?
       WHERE user_id = ? AND onboarding_step = 'language'`,
        locale,
        Date.now(),
        userId,
      ).changes === 1
    );
  }

  listAgentConnections(): AgentConnection[] {
    return this.db
      .all<AgentConnectionRow>(`
        SELECT ${AGENT_CONNECTION_COLUMNS}
        FROM uc_agent_registrations AS r
        LEFT JOIN uc_agent_connection_preferences AS p
          ON p.agent_registration_id = r.agent_registration_id
        ORDER BY r.created_at_ms, r.agent_registration_id
      `)
      .map((row) => this.toAgentConnection(row));
  }

  findAgentConnection(agentType: AgentTypeId, agentInstanceKey: AgentInstanceKey): AgentConnection | null {
    const row = this.db.get<AgentConnectionRow>(
      `
      SELECT ${AGENT_CONNECTION_COLUMNS}
      FROM uc_agent_registrations AS r
      LEFT JOIN uc_agent_connection_preferences AS p
        ON p.agent_registration_id = r.agent_registration_id
      WHERE r.agent_type = ? AND r.agent_instance_key = ?
    `,
      agentType,
      agentInstanceKey,
    );
    return row === undefined ? null : this.toAgentConnection(row);
  }

  getAgentConnection(agentRegistrationId: string): AgentConnection | null {
    const row = this.db.get<AgentConnectionRow>(
      `
      SELECT ${AGENT_CONNECTION_COLUMNS}
      FROM uc_agent_registrations AS r
      LEFT JOIN uc_agent_connection_preferences AS p
        ON p.agent_registration_id = r.agent_registration_id
      WHERE r.agent_registration_id = ?
    `,
      agentRegistrationId,
    );
    return row === undefined ? null : this.toAgentConnection(row);
  }

  insertAgentRegistration(agentType: AgentTypeId, agentInstanceKey: AgentInstanceKey, preference: AgentConnectionPreference): AgentConnection {
    const agentRegistrationId = randomUUID();
    const now = Date.now();
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO uc_agent_registrations
           (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
        agentRegistrationId,
        agentType,
        agentInstanceKey,
        now,
        now,
      );
      this.db.run(
        `INSERT INTO uc_agent_connection_preferences
           (agent_registration_id, preference, updated_at_ms) VALUES (?, ?, ?)`,
        agentRegistrationId,
        preference,
        now,
      );
      const created = this.getAgentConnection(agentRegistrationId);
      if (created === null) throw new UserControlStateCorrupt();
      return created;
    });
  }

  setAgentConnectionPreference(agentRegistrationId: string, preference: AgentConnectionPreference): boolean {
    return (
      this.db.run(
        `UPDATE uc_agent_connection_preferences SET preference = ?, updated_at_ms = ?
       WHERE agent_registration_id = ?`,
        preference,
        Date.now(),
        agentRegistrationId,
      ).changes === 1
    );
  }

  insertLocalAgentBinding(input: {
    agentRegistrationId: string;
    agentInstallationId: string;
    keychainAccount: string;
    secretHash: string;
    observedPluginDefinitionDigest: string | null;
  }): LocalAgentBinding {
    const bindingId = randomUUID();
    this.db.run(
      `INSERT INTO uc_local_agent_bindings
         (binding_id, agent_registration_id, agent_installation_id, keychain_account,
          secret_hash, observed_plugin_definition_digest, status, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
      bindingId,
      input.agentRegistrationId,
      input.agentInstallationId,
      input.keychainAccount,
      input.secretHash,
      input.observedPluginDefinitionDigest,
      Date.now(),
    );
    const created = this.getLocalAgentBinding(bindingId);
    if (created === null) throw new UserControlStateCorrupt();
    return created;
  }

  findActiveLocalAgentBinding(agentRegistrationId: string): LocalAgentBinding | null {
    const row = this.db.get<LocalAgentBindingRow>(
      `
      SELECT ${BINDING_COLUMNS} FROM uc_local_agent_bindings
      WHERE agent_registration_id = ? AND status = 'active'
    `,
      agentRegistrationId,
    );
    return row === undefined ? null : this.toLocalAgentBinding(row);
  }

  getLocalAgentBinding(bindingId: string): LocalAgentBinding | null {
    const row = this.db.get<LocalAgentBindingRow>(
      `
      SELECT ${BINDING_COLUMNS} FROM uc_local_agent_bindings WHERE binding_id = ?
    `,
      bindingId,
    );
    return row === undefined ? null : this.toLocalAgentBinding(row);
  }

  revokeLocalAgentBinding(bindingId: string): boolean {
    return (
      this.db.run(
        `UPDATE uc_local_agent_bindings SET status = 'revoked', revoked_at_ms = ?
       WHERE binding_id = ? AND status = 'active'`,
        Date.now(),
        bindingId,
      ).changes === 1
    );
  }

  replaceLocalAgentBindingCredential(bindingId: string, keychainAccount: string, secretHash: string): boolean {
    return (
      this.db.run(
        `UPDATE uc_local_agent_bindings SET keychain_account = ?, secret_hash = ?
       WHERE binding_id = ? AND status = 'active'`,
        keychainAccount,
        secretHash,
        bindingId,
      ).changes === 1
    );
  }

  observeLocalAgentBindingPluginDefinition(bindingId: string, digest: string): boolean {
    return (
      this.db.run(
        `UPDATE uc_local_agent_bindings SET observed_plugin_definition_digest = ?
       WHERE binding_id = ? AND status = 'active'`,
        digest,
        bindingId,
      ).changes === 1
    );
  }

  private toState(row: UserRow | undefined): UserControlState {
    const parsed = UserControlStateSchema.safeParse(
      row === undefined ? null : { userId: row.user_id, locale: row.locale, onboardingStep: row.onboarding_step },
    );
    if (!parsed.success) throw new UserControlStateCorrupt();
    return parsed.data;
  }

  private toLocalAgentBinding(row: LocalAgentBindingRow): LocalAgentBinding {
    const parsed = LocalAgentBindingSchema.safeParse({
      bindingId: row.binding_id,
      agentRegistrationId: row.agent_registration_id,
      agentInstallationId: row.agent_installation_id,
      keychainAccount: row.keychain_account,
      secretHash: row.secret_hash,
      observedPluginDefinitionDigest: row.observed_plugin_definition_digest,
      status: row.status,
    });
    if (!parsed.success) throw new UserControlStateCorrupt();
    return parsed.data;
  }

  private toAgentConnection(row: AgentConnectionRow): AgentConnection {
    const parsed = AgentConnectionSchema.safeParse({
      agentRegistrationId: row.agent_registration_id,
      agentType: row.agent_type,
      agentInstanceKey: row.agent_instance_key,
      preference: row.preference,
    });
    if (!parsed.success) throw new UserControlStateCorrupt();
    return parsed.data;
  }
}
