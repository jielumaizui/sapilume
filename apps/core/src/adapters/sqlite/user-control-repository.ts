import { randomUUID } from 'node:crypto';
import {
  AgentConnectionSchema,
  AgentProjectMappingSchema,
  LocalAgentBindingSchema,
  ProjectStateSchema,
  UserControlStateSchema,
  type AgentConnection,
  type AgentInstanceKey,
  type AgentConnectionPreference,
  type AgentProjectMapping,
  type LocalAgentBinding,
  type Locale,
  type OnboardingStep,
  type ProjectMappingKind,
  type ProjectState,
  type SupportedAgentType,
} from '../../modules/user-control/user-control-contract.js';
import {
  UserControlStateCorrupt,
  type UserControlRepository,
  type UserControlState,
} from '../../modules/user-control/user-control.js';
import type { SqliteDatabase } from './database.js';

interface UserRow {
  user_id: string;
  locale: string | null;
  onboarding_step: string;
  default_project_id: string | null;
}

interface ProjectRow {
  project_id: string;
  name: string;
}

interface AgentConnectionRow {
  agent_registration_id: string;
  agent_type: string;
  agent_instance_key: string;
  preference: string | null;
  default_project_id: string | null;
}

interface AgentProjectMappingRow {
  mapping_id: string;
  agent_registration_id: string;
  connector_installation_id: string | null;
  kind: string;
  mapping_key: string;
  project_id: string;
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

const USER_COLUMNS = 'user_id, locale, onboarding_step, default_project_id';

/** SQLite adapter for UserControl; it only touches uc_* tables. */
export class SqliteUserControlRepository implements UserControlRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getOrCreate(): UserControlState {
    const existing = this.db.all<UserRow>(
      `SELECT ${USER_COLUMNS} FROM uc_users`,
    );
    if (existing.length > 1) {
      throw new UserControlStateCorrupt();
    }
    if (existing[0]) {
      return this.toState(existing[0]);
    }
    const userId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO uc_users
         (user_id, locale, onboarding_step, default_project_id, created_at_ms, updated_at_ms)
       VALUES (?, NULL, 'bookmark', NULL, ?, ?)`,
      userId,
      now,
      now,
    );
    const created = this.db.get<UserRow>(
      `SELECT ${USER_COLUMNS} FROM uc_users WHERE user_id = ?`,
      userId,
    );
    return this.toState(created);
  }

  chooseLocale(userId: string, locale: Locale): boolean {
    const result = this.db.run(
      'UPDATE uc_users SET locale = ?, updated_at_ms = ? WHERE user_id = ?',
      locale,
      Date.now(),
      userId,
    );
    return result.changes === 1;
  }

  transitionOnboarding(
    userId: string,
    expectedStep: OnboardingStep,
    nextStep: OnboardingStep,
  ): boolean {
    const result = this.db.run(
      `UPDATE uc_users
       SET onboarding_step = ?, updated_at_ms = ?
       WHERE user_id = ? AND onboarding_step = ?`,
      nextStep,
      Date.now(),
      userId,
      expectedStep,
    );
    return result.changes === 1;
  }

  completeOnboarding(userId: string, locale: Locale): boolean {
    const result = this.db.run(
      `UPDATE uc_users
       SET locale = ?, onboarding_step = 'done', updated_at_ms = ?
       WHERE user_id = ? AND onboarding_step = 'language'`,
      locale,
      Date.now(),
      userId,
    );
    return result.changes === 1;
  }

  listProjects(): ProjectState[] {
    return this.db
      .all<ProjectRow>(
        'SELECT project_id, name FROM uc_projects ORDER BY name COLLATE NOCASE, project_id',
      )
      .map((row) => this.toProject(row));
  }

  findProjectByName(name: string): ProjectState | null {
    const row = this.db.get<ProjectRow>(
      'SELECT project_id, name FROM uc_projects WHERE name = ? COLLATE NOCASE',
      name,
    );
    return row === undefined ? null : this.toProject(row);
  }

  getProject(projectId: string): ProjectState | null {
    const row = this.db.get<ProjectRow>(
      'SELECT project_id, name FROM uc_projects WHERE project_id = ?',
      projectId,
    );
    return row === undefined ? null : this.toProject(row);
  }

  insertProject(name: string): ProjectState {
    const projectId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?)`,
      projectId,
      name,
      now,
      now,
    );
    const created = this.getProject(projectId);
    if (created === null) {
      throw new UserControlStateCorrupt();
    }
    return created;
  }

  renameProject(projectId: string, name: string): boolean {
    const result = this.db.run(
      'UPDATE uc_projects SET name = ?, updated_at_ms = ? WHERE project_id = ?',
      name,
      Date.now(),
      projectId,
    );
    return result.changes === 1;
  }

  setDefaultProject(userId: string, projectId: string): boolean {
    const result = this.db.run(
      'UPDATE uc_users SET default_project_id = ?, updated_at_ms = ? WHERE user_id = ?',
      projectId,
      Date.now(),
      userId,
    );
    return result.changes === 1;
  }

  listAgentConnections(): AgentConnection[] {
    return this.db
      .all<AgentConnectionRow>(
        `SELECT r.agent_registration_id, r.agent_type, r.agent_instance_key,
                p.preference, r.default_project_id
         FROM uc_agent_registrations AS r
         LEFT JOIN uc_agent_connection_preferences AS p
           ON p.agent_registration_id = r.agent_registration_id
         ORDER BY r.created_at_ms, r.agent_registration_id`,
      )
      .map((row) => this.toAgentConnection(row));
  }

  findAgentConnection(
    agentType: SupportedAgentType,
    agentInstanceKey: AgentInstanceKey,
  ): AgentConnection | null {
    const row = this.db.get<AgentConnectionRow>(
      `SELECT r.agent_registration_id, r.agent_type, r.agent_instance_key,
              p.preference, r.default_project_id
       FROM uc_agent_registrations AS r
       LEFT JOIN uc_agent_connection_preferences AS p
         ON p.agent_registration_id = r.agent_registration_id
       WHERE r.agent_type = ? AND r.agent_instance_key = ?`,
      agentType,
      agentInstanceKey,
    );
    return row === undefined ? null : this.toAgentConnection(row);
  }

  getAgentConnection(agentRegistrationId: string): AgentConnection | null {
    const row = this.db.get<AgentConnectionRow>(
      `SELECT r.agent_registration_id, r.agent_type, r.agent_instance_key,
              p.preference, r.default_project_id
       FROM uc_agent_registrations AS r
       LEFT JOIN uc_agent_connection_preferences AS p
         ON p.agent_registration_id = r.agent_registration_id
       WHERE r.agent_registration_id = ?`,
      agentRegistrationId,
    );
    return row === undefined ? null : this.toAgentConnection(row);
  }

  insertAgentRegistration(
    agentType: SupportedAgentType,
    agentInstanceKey: AgentInstanceKey,
    preference: AgentConnectionPreference,
  ): AgentConnection {
    const agentRegistrationId = randomUUID();
    const now = Date.now();
    // Registration and its preference are one authority: both rows land in a
    // single transaction so a registration can never exist without its
    // preference half.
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
           (agent_registration_id, preference, updated_at_ms)
         VALUES (?, ?, ?)`,
        agentRegistrationId,
        preference,
        now,
      );
      const created = this.getAgentConnection(agentRegistrationId);
      if (created === null) {
        throw new UserControlStateCorrupt();
      }
      return created;
    });
  }

  setAgentConnectionPreference(
    agentRegistrationId: string,
    preference: AgentConnectionPreference,
  ): boolean {
    const result = this.db.run(
      `UPDATE uc_agent_connection_preferences
       SET preference = ?, updated_at_ms = ?
       WHERE agent_registration_id = ?`,
      preference,
      Date.now(),
      agentRegistrationId,
    );
    return result.changes === 1;
  }

  private toState(row: UserRow | undefined): UserControlState {
    if (!row) {
      throw new UserControlStateCorrupt();
    }
    // A default Project that no longer exists is corruption; never fall back
    // to an arbitrary project.
    if (row.default_project_id !== null && this.getProject(row.default_project_id) === null) {
      throw new UserControlStateCorrupt();
    }
    const parsed = UserControlStateSchema.safeParse({
      userId: row.user_id,
      locale: row.locale,
      onboardingStep: row.onboarding_step,
      defaultProjectId: row.default_project_id,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
  }

  private toProject(row: ProjectRow): ProjectState {
    const parsed = ProjectStateSchema.safeParse({
      projectId: row.project_id,
      name: row.name,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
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
    if (created === null) {
      throw new UserControlStateCorrupt();
    }
    return created;
  }

  findActiveLocalAgentBinding(agentRegistrationId: string): LocalAgentBinding | null {
    const row = this.db.get<LocalAgentBindingRow>(
      `SELECT binding_id, agent_registration_id, agent_installation_id, keychain_account,
              secret_hash, observed_plugin_definition_digest, status
       FROM uc_local_agent_bindings
       WHERE agent_registration_id = ? AND status = 'active'`,
      agentRegistrationId,
    );
    return row === undefined ? null : this.toLocalAgentBinding(row);
  }

  getLocalAgentBinding(bindingId: string): LocalAgentBinding | null {
    const row = this.db.get<LocalAgentBindingRow>(
      `SELECT binding_id, agent_registration_id, agent_installation_id, keychain_account,
              secret_hash, observed_plugin_definition_digest, status
       FROM uc_local_agent_bindings
       WHERE binding_id = ?`,
      bindingId,
    );
    return row === undefined ? null : this.toLocalAgentBinding(row);
  }

  revokeLocalAgentBinding(bindingId: string): boolean {
    const result = this.db.run(
      `UPDATE uc_local_agent_bindings
       SET status = 'revoked', revoked_at_ms = ?
       WHERE binding_id = ? AND status = 'active'`,
      Date.now(),
      bindingId,
    );
    return result.changes === 1;
  }

  replaceLocalAgentBindingCredential(
    bindingId: string,
    keychainAccount: string,
    secretHash: string,
  ): boolean {
    const result = this.db.run(
      `UPDATE uc_local_agent_bindings
       SET keychain_account = ?, secret_hash = ?
       WHERE binding_id = ? AND status = 'active'`,
      keychainAccount,
      secretHash,
      bindingId,
    );
    return result.changes === 1;
  }

  observeLocalAgentBindingPluginDefinition(bindingId: string, digest: string): boolean {
    const result = this.db.run(
      `UPDATE uc_local_agent_bindings
       SET observed_plugin_definition_digest = ?
       WHERE binding_id = ? AND status = 'active'`,
      digest,
      bindingId,
    );
    return result.changes === 1;
  }

  setAgentDefaultProject(agentRegistrationId: string, projectId: string | null): boolean {
    const result = this.db.run(
      'UPDATE uc_agent_registrations SET default_project_id = ?, updated_at_ms = ? WHERE agent_registration_id = ?',
      projectId,
      Date.now(),
      agentRegistrationId,
    );
    return result.changes === 1;
  }

  findAgentProjectMapping(
    agentRegistrationId: string,
    connectorInstallationId: string | null,
    kind: ProjectMappingKind,
    key: string,
  ): AgentProjectMapping | null {
    const row = this.db.get<AgentProjectMappingRow>(
      `SELECT mapping_id, agent_registration_id, connector_installation_id,
              kind, mapping_key, project_id
       FROM uc_agent_project_mappings
       WHERE agent_registration_id = ? AND connector_installation_id IS ?
         AND kind = ? AND mapping_key = ?`,
      agentRegistrationId,
      connectorInstallationId,
      kind,
      key,
    );
    return row === undefined ? null : this.toAgentProjectMapping(row);
  }

  upsertAgentProjectMapping(input: {
    agentRegistrationId: string;
    connectorInstallationId: string | null;
    kind: ProjectMappingKind;
    key: string;
    projectId: string;
  }): AgentProjectMapping {
    const now = Date.now();
    const existing = this.findAgentProjectMapping(
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.kind,
      input.key,
    );
    if (existing === null) {
      this.db.run(
        `INSERT INTO uc_agent_project_mappings
           (mapping_id, agent_registration_id, connector_installation_id, kind,
            mapping_key, project_id, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.kind,
        input.key,
        input.projectId,
        now,
        now,
      );
    } else {
      this.db.run(
        `UPDATE uc_agent_project_mappings
         SET project_id = ?, updated_at_ms = ? WHERE mapping_id = ?`,
        input.projectId,
        now,
        existing.mappingId,
      );
    }
    const stored = this.findAgentProjectMapping(
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.kind,
      input.key,
    );
    if (stored === null) {
      throw new UserControlStateCorrupt();
    }
    return stored;
  }

  removeAgentProjectMapping(mappingId: string): boolean {
    const result = this.db.run(
      'DELETE FROM uc_agent_project_mappings WHERE mapping_id = ?',
      mappingId,
    );
    return result.changes === 1;
  }

  listAgentProjectMappings(agentRegistrationId: string): AgentProjectMapping[] {
    return this.db
      .all<AgentProjectMappingRow>(
        `SELECT mapping_id, agent_registration_id, connector_installation_id,
                kind, mapping_key, project_id
         FROM uc_agent_project_mappings
         WHERE agent_registration_id = ?
         ORDER BY kind, mapping_key`,
        agentRegistrationId,
      )
      .map((row) => this.toAgentProjectMapping(row));
  }

  private toAgentProjectMapping(row: AgentProjectMappingRow): AgentProjectMapping {
    const parsed = AgentProjectMappingSchema.safeParse({
      mappingId: row.mapping_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      kind: row.kind,
      key: row.mapping_key,
      projectId: row.project_id,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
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
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
  }

  private toAgentConnection(row: AgentConnectionRow): AgentConnection {
    // The LEFT JOIN is deliberate: a missing preference row yields NULL and
    // fails closed here instead of inventing a default preference.
    const parsed = AgentConnectionSchema.safeParse({
      agentRegistrationId: row.agent_registration_id,
      agentType: row.agent_type,
      agentInstanceKey: row.agent_instance_key,
      preference: row.preference,
      defaultProjectId: row.default_project_id,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
  }
}
