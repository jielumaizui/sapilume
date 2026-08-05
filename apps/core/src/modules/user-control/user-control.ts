import type {
  AgentConnection,
  AgentConnectionPreference,
  AgentProjectMapping,
  LocalAgentBinding,
  Locale,
  OnboardingStep,
  ProjectMappingKind,
  ProjectResolution,
  ProjectState,
  SupportedAgentType,
  UserControlState,
} from './user-control-contract.js';

export type { ProjectState, UserControlState } from './user-control-contract.js';

/** UserControl persistence seam; implementations may only mutate uc_* state. */
export interface UserControlRepository {
  getOrCreate(): UserControlState;
  chooseLocale(userId: string, locale: Locale): boolean;
  transitionOnboarding(
    userId: string,
    expectedStep: OnboardingStep,
    nextStep: OnboardingStep,
  ): boolean;
  completeOnboarding(userId: string, locale: Locale): boolean;
  listProjects(): ProjectState[];
  findProjectByName(name: string): ProjectState | null;
  getProject(projectId: string): ProjectState | null;
  insertProject(name: string): ProjectState;
  renameProject(projectId: string, name: string): boolean;
  setDefaultProject(userId: string, projectId: string): boolean;
  listAgentConnections(): AgentConnection[];
  findAgentConnection(agentType: SupportedAgentType): AgentConnection | null;
  getAgentConnection(agentRegistrationId: string): AgentConnection | null;
  insertAgentRegistration(
    agentType: SupportedAgentType,
    preference: AgentConnectionPreference,
  ): AgentConnection;
  setAgentConnectionPreference(
    agentRegistrationId: string,
    preference: AgentConnectionPreference,
  ): boolean;
  insertLocalAgentBinding(input: {
    agentRegistrationId: string;
    agentInstallationId: string;
    keychainAccount: string;
    secretHash: string;
    observedPluginDefinitionDigest: string | null;
  }): LocalAgentBinding;
  findActiveLocalAgentBinding(agentRegistrationId: string): LocalAgentBinding | null;
  getLocalAgentBinding(bindingId: string): LocalAgentBinding | null;
  revokeLocalAgentBinding(bindingId: string): boolean;
  replaceLocalAgentBindingCredential(
    bindingId: string,
    keychainAccount: string,
    secretHash: string,
  ): boolean;
  observeLocalAgentBindingPluginDefinition(bindingId: string, digest: string): boolean;
  setAgentDefaultProject(agentRegistrationId: string, projectId: string | null): boolean;
  findAgentProjectMapping(
    agentRegistrationId: string,
    connectorInstallationId: string | null,
    kind: ProjectMappingKind,
    key: string,
  ): AgentProjectMapping | null;
  upsertAgentProjectMapping(input: {
    agentRegistrationId: string;
    connectorInstallationId: string | null;
    kind: ProjectMappingKind;
    key: string;
    projectId: string;
  }): AgentProjectMapping;
  removeAgentProjectMapping(mappingId: string): boolean;
  listAgentProjectMappings(agentRegistrationId: string): AgentProjectMapping[];
}

/**
 * Narrow synchronous query port for other modules (v2.2
 * UserControlAccessPort). It never hands out mutable state and it fails on a
 * dangling default Project instead of falling back to an arbitrary one.
 */
export interface UserControlAccessSnapshot {
  readonly userId: string;
  readonly defaultProjectId: string | null;
}

export interface UserControlAccessPort {
  getAccessSnapshot(): UserControlAccessSnapshot;
}

export class UserControlStateCorrupt extends Error {
  readonly code = 'USER_CONTROL_STATE_CORRUPT';

  constructor() {
    super('The authoritative UserControl state is missing or invalid');
    this.name = 'UserControlStateCorrupt';
  }
}

export class UserControlTransitionInvalid extends Error {
  readonly code = 'USER_CONTROL_TRANSITION_INVALID';

  constructor(readonly currentStep: OnboardingStep, readonly requestedStep: OnboardingStep) {
    super(`Cannot move FirstRunOnboarding from ${currentStep} to ${requestedStep}`);
    this.name = 'UserControlTransitionInvalid';
  }
}

export class ProjectNameInvalid extends Error {
  readonly code = 'PROJECT_NAME_INVALID';

  constructor() {
    super('A Project name must contain at least one non-whitespace character');
    this.name = 'ProjectNameInvalid';
  }
}

export class ProjectNameConflict extends Error {
  readonly code = 'PROJECT_NAME_CONFLICT';

  constructor(readonly projectName: string) {
    super(`A Project named "${projectName}" already exists`);
    this.name = 'ProjectNameConflict';
  }
}

export class ProjectUnknown extends Error {
  readonly code = 'PROJECT_UNKNOWN';

  constructor(readonly projectId: string) {
    super(`No Project with id ${projectId}`);
    this.name = 'ProjectUnknown';
  }
}

export class AgentRegistrationUnknown extends Error {
  readonly code = 'AGENT_REGISTRATION_UNKNOWN';

  constructor(readonly agentRegistrationId: string) {
    super(`No AgentRegistration with id ${agentRegistrationId}`);
    this.name = 'AgentRegistrationUnknown';
  }
}

export class AgentBindingActiveExists extends Error {
  readonly code = 'AGENT_BINDING_ACTIVE_EXISTS';

  constructor(readonly agentRegistrationId: string) {
    super(`AgentRegistration ${agentRegistrationId} already has an active LocalAgentBinding`);
    this.name = 'AgentBindingActiveExists';
  }
}

function normalizeProjectName(rawName: string): string {
  const name = rawName.trim();
  if (name.length === 0) {
    throw new ProjectNameInvalid();
  }
  return name;
}

/**
 * UserControl: the single local user, locale and onboarding commands, and
 * Projects with the authorized default selection (F0-02). Agent
 * registrations and authorization arrive with their own slices (F0-03+).
 */
export class UserControl implements UserControlAccessPort {
  constructor(private readonly repository: UserControlRepository) {}

  getState(): UserControlState {
    return this.repository.getOrCreate();
  }

  getAccessSnapshot(): UserControlAccessSnapshot {
    const state = this.getState();
    return { userId: state.userId, defaultProjectId: state.defaultProjectId };
  }

  chooseLocale(locale: Locale): UserControlState {
    const current = this.getState();
    if (!this.repository.chooseLocale(current.userId, locale)) {
      throw new UserControlStateCorrupt();
    }
    return this.getState();
  }

  acknowledgeBookmark(): UserControlState {
    const current = this.getState();
    if (current.onboardingStep === 'language') {
      return current;
    }
    if (current.onboardingStep !== 'bookmark') {
      throw new UserControlTransitionInvalid(current.onboardingStep, 'language');
    }
    if (!this.repository.transitionOnboarding(current.userId, 'bookmark', 'language')) {
      throw new UserControlStateCorrupt();
    }
    return this.getState();
  }

  completeOnboarding(locale: Locale): UserControlState {
    const current = this.getState();
    if (current.onboardingStep === 'done' && current.locale === locale) {
      return current;
    }
    if (current.onboardingStep !== 'language') {
      throw new UserControlTransitionInvalid(current.onboardingStep, 'done');
    }
    if (!this.repository.completeOnboarding(current.userId, locale)) {
      throw new UserControlStateCorrupt();
    }
    return this.getState();
  }

  restartOnboarding(): UserControlState {
    const current = this.getState();
    if (current.onboardingStep === 'bookmark') {
      return current;
    }
    if (current.onboardingStep !== 'done') {
      throw new UserControlTransitionInvalid(current.onboardingStep, 'bookmark');
    }
    if (!this.repository.transitionOnboarding(current.userId, 'done', 'bookmark')) {
      throw new UserControlStateCorrupt();
    }
    return this.getState();
  }

  listProjects(): ProjectState[] {
    return this.repository.listProjects();
  }

  createProject(rawName: string): ProjectState {
    const name = normalizeProjectName(rawName);
    if (this.repository.findProjectByName(name) !== null) {
      throw new ProjectNameConflict(name);
    }
    return this.repository.insertProject(name);
  }

  renameProject(projectId: string, rawName: string): ProjectState {
    const name = normalizeProjectName(rawName);
    const existing = this.repository.getProject(projectId);
    if (existing === null) {
      throw new ProjectUnknown(projectId);
    }
    const conflict = this.repository.findProjectByName(name);
    if (conflict !== null && conflict.projectId !== projectId) {
      throw new ProjectNameConflict(name);
    }
    if (existing.name === name) {
      return existing;
    }
    if (!this.repository.renameProject(projectId, name)) {
      throw new UserControlStateCorrupt();
    }
    const renamed = this.repository.getProject(projectId);
    if (renamed === null) {
      throw new UserControlStateCorrupt();
    }
    return renamed;
  }

  selectProject(projectId: string): UserControlState {
    if (this.repository.getProject(projectId) === null) {
      throw new ProjectUnknown(projectId);
    }
    const current = this.getState();
    if (current.defaultProjectId === projectId) {
      return current;
    }
    if (!this.repository.setDefaultProject(current.userId, projectId)) {
      throw new UserControlStateCorrupt();
    }
    return this.getState();
  }

  /**
   * Registers a supported agent exactly once. A repeated registration for the
   * same type is an idempotent read: the stored preference (possibly changed
   * by the user) is never reset by re-registration.
   */
  registerAgent(
    agentType: SupportedAgentType,
    preference: AgentConnectionPreference,
  ): AgentConnection {
    const existing = this.repository.findAgentConnection(agentType);
    if (existing !== null) {
      return existing;
    }
    return this.repository.insertAgentRegistration(agentType, preference);
  }

  listAgentConnections(): AgentConnection[] {
    return this.repository.listAgentConnections();
  }

  getAgentConnection(agentRegistrationId: string): AgentConnection | null {
    return this.repository.getAgentConnection(agentRegistrationId);
  }

  setAgentConnectionPreference(
    agentRegistrationId: string,
    preference: AgentConnectionPreference,
  ): AgentConnection {
    const current = this.repository.getAgentConnection(agentRegistrationId);
    if (current === null) {
      throw new AgentRegistrationUnknown(agentRegistrationId);
    }
    if (current.preference === preference) {
      return current;
    }
    if (!this.repository.setAgentConnectionPreference(agentRegistrationId, preference)) {
      throw new UserControlStateCorrupt();
    }
    const updated = this.repository.getAgentConnection(agentRegistrationId);
    if (updated === null) {
      throw new UserControlStateCorrupt();
    }
    return updated;
  }

  /** Creates binding metadata; at most one active binding per registration. */
  createLocalAgentBinding(input: {
    agentRegistrationId: string;
    agentInstallationId: string;
    keychainAccount: string;
    secretHash: string;
    observedPluginDefinitionDigest: string | null;
  }): LocalAgentBinding {
    if (this.repository.findActiveLocalAgentBinding(input.agentRegistrationId) !== null) {
      throw new AgentBindingActiveExists(input.agentRegistrationId);
    }
    return this.repository.insertLocalAgentBinding(input);
  }

  getActiveLocalAgentBinding(agentRegistrationId: string): LocalAgentBinding | null {
    return this.repository.findActiveLocalAgentBinding(agentRegistrationId);
  }

  /** Sets or clears the registration-level authorized default Project. */
  setAgentDefaultProject(agentRegistrationId: string, projectId: string | null): AgentConnection {
    if (this.repository.getAgentConnection(agentRegistrationId) === null) {
      throw new AgentRegistrationUnknown(agentRegistrationId);
    }
    if (projectId !== null && this.repository.getProject(projectId) === null) {
      throw new ProjectUnknown(projectId);
    }
    if (!this.repository.setAgentDefaultProject(agentRegistrationId, projectId)) {
      throw new UserControlStateCorrupt();
    }
    const updated = this.repository.getAgentConnection(agentRegistrationId);
    if (updated === null) {
      throw new UserControlStateCorrupt();
    }
    return updated;
  }

  upsertAgentProjectMapping(input: {
    agentRegistrationId: string;
    connectorInstallationId: string | null;
    kind: ProjectMappingKind;
    key: string;
    projectId: string;
  }): AgentProjectMapping {
    if (this.repository.getAgentConnection(input.agentRegistrationId) === null) {
      throw new AgentRegistrationUnknown(input.agentRegistrationId);
    }
    if (this.repository.getProject(input.projectId) === null) {
      throw new ProjectUnknown(input.projectId);
    }
    const key = input.key.trim();
    if (key.length === 0) {
      throw new UserControlStateCorrupt();
    }
    if (
      (input.kind === 'cwd' && input.connectorInstallationId !== null) ||
      (input.kind === 'native_session' && input.connectorInstallationId === null)
    ) {
      throw new UserControlStateCorrupt();
    }
    return this.repository.upsertAgentProjectMapping({ ...input, key });
  }

  /** Idempotent: removing an already-absent mapping is a no-op. */
  removeAgentProjectMapping(mappingId: string): void {
    this.repository.removeAgentProjectMapping(mappingId);
  }

  listAgentProjectMappings(agentRegistrationId: string): AgentProjectMapping[] {
    return this.repository.listAgentProjectMappings(agentRegistrationId);
  }

  /**
   * ProjectResolution (detailed design §6.5): explicit native-session and
   * workspace/CWD mappings first; conflicting hits are AMBIGUOUS; otherwise
   * the registration's authorized default; nothing is ever guessed.
   */
  resolveAgentProject(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId?: string | undefined;
    cwd?: string | undefined;
  }): ProjectResolution {
    const sessionHit = input.nativeSessionId
      ? this.repository.findAgentProjectMapping(
          input.agentRegistrationId,
          input.connectorInstallationId,
          'native_session',
          input.nativeSessionId,
        )
      : null;
    const cwdHit = input.cwd
      ? this.repository.findAgentProjectMapping(input.agentRegistrationId, null, 'cwd', input.cwd)
      : null;

    if (sessionHit !== null && cwdHit !== null && sessionHit.projectId !== cwdHit.projectId) {
      return {
        outcome: 'AMBIGUOUS',
        candidateProjectIds: [sessionHit.projectId, cwdHit.projectId],
      };
    }
    const exact = sessionHit ?? cwdHit;
    if (exact !== null) {
      // A mapping pointing at a vanished Project is corruption, not a
      // fallback candidate.
      if (this.repository.getProject(exact.projectId) === null) {
        throw new UserControlStateCorrupt();
      }
      return { outcome: 'EXACT', projectId: exact.projectId, source: exact.kind };
    }
    const connection = this.repository.getAgentConnection(input.agentRegistrationId);
    if (connection === null) {
      throw new AgentRegistrationUnknown(input.agentRegistrationId);
    }
    if (connection.defaultProjectId !== null) {
      // A dangling default is corruption, never a reason to fall back.
      if (this.repository.getProject(connection.defaultProjectId) === null) {
        throw new UserControlStateCorrupt();
      }
      return { outcome: 'AUTHORIZED_DEFAULT', projectId: connection.defaultProjectId };
    }
    return { outcome: 'UNBOUND' };
  }

  /** Atomically records the binding credential account and its secret fingerprint. */
  replaceLocalAgentBindingCredential(
    bindingId: string,
    keychainAccount: string,
    secretHash: string,
  ): void {
    if (
      !this.repository.replaceLocalAgentBindingCredential(
        bindingId,
        keychainAccount,
        secretHash,
      )
    ) {
      throw new UserControlStateCorrupt();
    }
  }

  /** Records the exact plugin definition that produced a successful Hook handshake. */
  observeLocalAgentBindingPluginDefinition(bindingId: string, digest: string): LocalAgentBinding {
    if (!this.repository.observeLocalAgentBindingPluginDefinition(bindingId, digest)) {
      throw new UserControlStateCorrupt();
    }
    const observed = this.repository.getLocalAgentBinding(bindingId);
    if (observed === null) {
      throw new UserControlStateCorrupt();
    }
    return observed;
  }

  revokeLocalAgentBinding(bindingId: string): LocalAgentBinding {
    const existing = this.repository.getLocalAgentBinding(bindingId);
    if (existing === null) {
      throw new UserControlStateCorrupt();
    }
    if (existing.status === 'revoked') {
      return existing;
    }
    if (!this.repository.revokeLocalAgentBinding(bindingId)) {
      throw new UserControlStateCorrupt();
    }
    const revoked = this.repository.getLocalAgentBinding(bindingId);
    if (revoked === null) {
      throw new UserControlStateCorrupt();
    }
    return revoked;
  }
}
