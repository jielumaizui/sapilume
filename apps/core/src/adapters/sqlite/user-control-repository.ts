import { randomUUID } from 'node:crypto';
import {
  AgentConnectionSchema,
  ProjectStateSchema,
  UserControlStateSchema,
  type AgentConnection,
  type AgentConnectionPreference,
  type Locale,
  type OnboardingStep,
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
  preference: string | null;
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
        `SELECT r.agent_registration_id, r.agent_type, p.preference
         FROM uc_agent_registrations AS r
         LEFT JOIN uc_agent_connection_preferences AS p
           ON p.agent_registration_id = r.agent_registration_id
         ORDER BY r.created_at_ms, r.agent_registration_id`,
      )
      .map((row) => this.toAgentConnection(row));
  }

  findAgentConnection(agentType: SupportedAgentType): AgentConnection | null {
    const row = this.db.get<AgentConnectionRow>(
      `SELECT r.agent_registration_id, r.agent_type, p.preference
       FROM uc_agent_registrations AS r
       LEFT JOIN uc_agent_connection_preferences AS p
         ON p.agent_registration_id = r.agent_registration_id
       WHERE r.agent_type = ?`,
      agentType,
    );
    return row === undefined ? null : this.toAgentConnection(row);
  }

  getAgentConnection(agentRegistrationId: string): AgentConnection | null {
    const row = this.db.get<AgentConnectionRow>(
      `SELECT r.agent_registration_id, r.agent_type, p.preference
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
           (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?)`,
        agentRegistrationId,
        agentType,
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

  private toAgentConnection(row: AgentConnectionRow): AgentConnection {
    // The LEFT JOIN is deliberate: a missing preference row yields NULL and
    // fails closed here instead of inventing a default preference.
    const parsed = AgentConnectionSchema.safeParse({
      agentRegistrationId: row.agent_registration_id,
      agentType: row.agent_type,
      preference: row.preference,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
  }
}
