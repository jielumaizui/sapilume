import { randomUUID } from 'node:crypto';
import type { CognitionScopeAuthorizationPort } from '../cognition/cognition.js';
import { userTextAuthorizesUserGlobalScope } from './cognition-scope-authorization.js';
import {
  classifyModelEndpoint,
  PRIMARY_AGENT_INSTANCE_KEY,
  type AgentInstanceKey,
  type AgentConnection,
  type AgentConnectionPreference,
  type AgentProjectMapping,
  type CognitionModelProfile,
  type LocalAgentBinding,
  type Locale,
  type ModelProcessingLocation,
  type OnboardingStep,
  type ProjectMappingKind,
  type ProjectResolution,
  type ProjectState,
  type SupportedAgentType,
  type UserControlState,
} from './user-control-contract.js';

export type { CognitionModelProfile } from './user-control-contract.js';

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
  findAgentConnection(
    agentType: SupportedAgentType,
    agentInstanceKey: AgentInstanceKey,
  ): AgentConnection | null;
  getAgentConnection(agentRegistrationId: string): AgentConnection | null;
  insertAgentRegistration(
    agentType: SupportedAgentType,
    agentInstanceKey: AgentInstanceKey,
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

/** Non-secret CognitionModelProfile persistence seam (uc_*). */
export interface ModelProfileRepository {
  listProfiles(): CognitionModelProfile[];
  findProfileById(profileId: string): CognitionModelProfile | null;
  insertProfile(profile: CognitionModelProfile): void;
  updateCandidateProfile(input: {
    profileId: string;
    endpointUrl: string;
    modelId: string;
    processingLocation: ModelProcessingLocation;
    credentialRef: string | null;
    credentialFingerprint: string | null;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    timeoutMs: number;
    expectedGeneration: number;
  }): number | null;
  transitionProfileToVerified(input: {
    profileId: string;
    expectedGeneration: number;
    smokedAtMs: number;
  }): boolean;
  activateProfile(input: { profileId: string; expectedGeneration: number }): boolean;
}

export class ModelProfileEndpointInvalid extends Error {
  readonly code = 'MODEL_PROFILE_ENDPOINT_INVALID';

  constructor(detail: string) {
    super(`The model endpoint is invalid: ${detail}`);
    this.name = 'ModelProfileEndpointInvalid';
  }
}

export class ModelProfileUnknown extends Error {
  readonly code = 'MODEL_PROFILE_UNKNOWN';

  constructor(readonly profileId: string) {
    super(`No CognitionModelProfile with id ${profileId}`);
    this.name = 'ModelProfileUnknown';
  }
}

export class ModelProfileStoreMissing extends Error {
  readonly code = 'MODEL_PROFILE_STORE_MISSING';

  constructor() {
    super('The model profile persistence seam is not wired for this UserControl');
    this.name = 'ModelProfileStoreMissing';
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
export class UserControl implements UserControlAccessPort, CognitionScopeAuthorizationPort {
  constructor(
    private readonly repository: UserControlRepository,
    private readonly modelProfiles: ModelProfileRepository | null = null,
    /** Physical CWD identity belongs at the platform boundary, not in SQLite. */
    private readonly canonicalizeCwd: (cwd: string) => string = (cwd) => cwd,
  ) {}

  /** Every stored CognitionModelProfile (non-secret state). */
  listCognitionModelProfiles(): CognitionModelProfile[] {
    return this.requireModelProfiles().listProfiles();
  }

  /**
   * Creates or edits an LLM candidate profile. Editing any live profile
   * (candidate, verified or active) returns it to the unverified candidate
   * state and bumps the generation, so older scoped grants and smoke
   * receipts stop matching; the changed profile must be verified and
   * activated again (F1-04).
   */
  saveCognitionModelProfileCandidate(input: {
    profileId?: string | undefined;
    /** Explicit identity for a create (the credential account derives from it). */
    createId?: string | undefined;
    endpointUrl: string;
    modelId: string;
    credentialRef: string | null;
    credentialFingerprint: string | null;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    timeoutMs: number;
  }): CognitionModelProfile {
    const repository = this.requireModelProfiles();
    const endpoint = classifyModelEndpoint(input.endpointUrl);
    if (endpoint === null) {
      throw new ModelProfileEndpointInvalid(
        'expected http(s) without query, fragment or userinfo; REMOTE requires HTTPS',
      );
    }
    if (
      !Number.isInteger(input.inputBudgetTokens) ||
      input.inputBudgetTokens < 1 ||
      !Number.isInteger(input.outputBudgetTokens) ||
      input.outputBudgetTokens < 1 ||
      !Number.isInteger(input.timeoutMs) ||
      input.timeoutMs < 1000 ||
      input.timeoutMs > 120000 ||
      input.modelId.trim().length === 0
    ) {
      throw new ModelProfileEndpointInvalid('budgets and timeout are outside their bounds');
    }
    if ((input.credentialRef === null) !== (input.credentialFingerprint === null)) {
      throw new ModelProfileEndpointInvalid(
        'credential reference and fingerprint must be set together',
      );
    }

    if (input.profileId === undefined) {
      const now = Date.now();
      const profile: CognitionModelProfile = {
        profileId: input.createId ?? randomUUID(),
        adapterKind: 'OPENAI_COMPATIBLE',
        endpointUrl: input.endpointUrl,
        modelId: input.modelId,
        processingLocation: endpoint.processingLocation,
        credentialRef: input.credentialRef,
        credentialFingerprint: input.credentialFingerprint,
        inputBudgetTokens: input.inputBudgetTokens,
        outputBudgetTokens: input.outputBudgetTokens,
        timeoutMs: input.timeoutMs,
        state: 'candidate',
        generation: 1,
        createdAtMs: now,
        updatedAtMs: now,
      };
      repository.insertProfile(profile);
      return profile;
    }

    const existing = repository.findProfileById(input.profileId);
    if (
      existing === null ||
      (existing.state !== 'candidate' &&
        existing.state !== 'verified' &&
        existing.state !== 'active')
    ) {
      throw new ModelProfileUnknown(input.profileId);
    }
    const nextGeneration = repository.updateCandidateProfile({
      profileId: input.profileId,
      endpointUrl: input.endpointUrl,
      modelId: input.modelId,
      processingLocation: endpoint.processingLocation,
      credentialRef: input.credentialRef,
      credentialFingerprint: input.credentialFingerprint,
      inputBudgetTokens: input.inputBudgetTokens,
      outputBudgetTokens: input.outputBudgetTokens,
      timeoutMs: input.timeoutMs,
      expectedGeneration: existing.generation,
    });
    if (nextGeneration === null) {
      throw new UserControlStateCorrupt();
    }
    const updated = repository.findProfileById(input.profileId);
    if (updated === null || updated.generation !== existing.generation + 1) {
      throw new UserControlStateCorrupt();
    }
    return updated;
  }

  /**
   * Writes the F1-04 verification receipt after a successful synthetic
   * smoke: candidate (or re-smoked verified) → verified with a generation
   * CAS and the smoke timestamp. Writing the receipt never bumps the
   * generation, so it cannot invalidate itself.
   */
  markCognitionModelProfileVerified(input: {
    profileId: string;
    expectedGeneration: number;
    smokedAtMs: number;
  }): CognitionModelProfile {
    const repository = this.requireModelProfiles();
    if (!repository.transitionProfileToVerified(input)) {
      throw new UserControlStateCorrupt();
    }
    const verified = repository.findProfileById(input.profileId);
    if (
      verified === null ||
      verified.state !== 'verified' ||
      verified.generation !== input.expectedGeneration
    ) {
      throw new UserControlStateCorrupt();
    }
    return verified;
  }

  /**
   * Activates a verified profile with a generation CAS: the current active
   * profile retires and exactly one active remains. Activation only checks
   * the candidate generation, the same-generation receipt and capability
   * (the caller's part); it never creates a DataUse grant.
   */
  activateCognitionModelProfile(input: {
    profileId: string;
    expectedGeneration: number;
  }): CognitionModelProfile {
    const repository = this.requireModelProfiles();
    if (!repository.activateProfile(input)) {
      throw new UserControlStateCorrupt();
    }
    const activated = repository.findProfileById(input.profileId);
    if (
      activated === null ||
      activated.state !== 'active' ||
      activated.generation !== input.expectedGeneration
    ) {
      throw new UserControlStateCorrupt();
    }
    return activated;
  }

  private requireModelProfiles(): ModelProfileRepository {
    if (this.modelProfiles === null) {
      throw new ModelProfileStoreMissing();
    }
    return this.modelProfiles;
  }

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

  /**
   * The explicit user action (browser confirmation or MCP command) is the
   * authority for an expansion. UserControl validates both the requested
   * target and the auditable authorization basis instead of trusting one
   * transport's requestedScope field.
   * This does not touch DataUsePermission: cognition scope and permission are
   * deliberately separate state transitions.
   */
  authorizeCognitionScopeChange(
    input: Parameters<CognitionScopeAuthorizationPort['authorizeCognitionScopeChange']>[0],
  ): ReturnType<CognitionScopeAuthorizationPort['authorizeCognitionScopeChange']> {
    if (this.repository.getProject(input.projectId) === null) {
      throw new ProjectUnknown(input.projectId);
    }
    if (input.requestedScope === 'PROJECT_AGENT') {
      if (input.scopeAgentRegistrationId === null) {
        throw new UserControlStateCorrupt();
      }
      if (this.repository.getAgentConnection(input.scopeAgentRegistrationId) === null) {
        throw new AgentRegistrationUnknown(input.scopeAgentRegistrationId);
      }
      return {
        effectiveScope: 'PROJECT_AGENT',
        scopeAgentRegistrationId: input.scopeAgentRegistrationId,
        authorizationBasis: null,
        authorizationCommandId: null,
      };
    }
    if (input.scopeAgentRegistrationId !== null) {
      throw new UserControlStateCorrupt();
    }
    if (input.requestedScope !== 'USER_GLOBAL') {
      return {
        effectiveScope: input.requestedScope,
        scopeAgentRegistrationId: null,
        authorizationBasis: null,
        authorizationCommandId: null,
      };
    }
    if (input.commandChannel === 'HOOK') {
      throw new UserControlStateCorrupt();
    }
    const browserConfirmation =
      input.commandChannel === 'BROWSER' && input.authorizationBasis === 'BROWSER_SCOPE_DIALOG';
    const commandAuthorization =
      input.authorizationBasis === 'COMMAND_TEXT' &&
      userTextAuthorizesUserGlobalScope(input.commandText);
    if (!browserConfirmation && !commandAuthorization) {
      throw new UserControlStateCorrupt();
    }
    return {
      effectiveScope: 'USER_GLOBAL',
      scopeAgentRegistrationId: null,
      authorizationBasis: browserConfirmation ? 'BROWSER_SCOPE_DIALOG' : 'COMMAND_TEXT',
      authorizationCommandId: input.commandId,
    };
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
    const existing = this.repository.findAgentConnection(agentType, PRIMARY_AGENT_INSTANCE_KEY);
    if (existing !== null) {
      return existing;
    }
    return this.repository.insertAgentRegistration(
      agentType,
      PRIMARY_AGENT_INSTANCE_KEY,
      preference,
    );
  }

  listAgentConnections(): AgentConnection[] {
    return this.repository.listAgentConnections();
  }

  /** Production Connector paths are intentionally pinned to P1's primary instance. */
  getPrimaryAgentConnection(agentType: SupportedAgentType): AgentConnection | null {
    return this.repository.findAgentConnection(agentType, PRIMARY_AGENT_INSTANCE_KEY);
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
    const key =
      input.kind === 'cwd'
        ? this.normalizeCwdKey(input.key, { rejectEmpty: true })
        : input.key.trim();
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
    const cwdHits = input.cwd ? this.findEquivalentCwdMappings(input.agentRegistrationId, input.cwd) : [];
    const candidateProjectIds = [
      ...(sessionHit === null ? [] : [sessionHit.projectId]),
      ...cwdHits.map((mapping) => mapping.projectId),
    ].filter((projectId, index, all) => all.indexOf(projectId) === index);

    if (candidateProjectIds.length > 1) {
      return {
        outcome: 'AMBIGUOUS',
        candidateProjectIds,
      };
    }
    const exact = sessionHit ?? cwdHits[0] ?? null;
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

  private normalizeCwdKey(rawCwd: string, options: { rejectEmpty: boolean }): string {
    const trimmed = rawCwd.trim();
    if (trimmed.length === 0) {
      if (options.rejectEmpty) {
        throw new UserControlStateCorrupt();
      }
      return '';
    }
    const canonical = this.canonicalizeCwd(trimmed).trim();
    if (canonical.length === 0) {
      throw new UserControlStateCorrupt();
    }
    return canonical;
  }

  /**
   * A forward write stores the platform's canonical path. During the F1-11
   * rollout, historical rows may still use an alias such as /tmp, so compare
   * their physical identities too. More than one Project is deliberately an
   * ambiguity, never a silent migration or a default-project fallback.
   */
  private findEquivalentCwdMappings(
    agentRegistrationId: string,
    cwd: string,
  ): AgentProjectMapping[] {
    const canonicalCwd = this.normalizeCwdKey(cwd, { rejectEmpty: false });
    if (canonicalCwd.length === 0) {
      return [];
    }
    return this.repository
      .listAgentProjectMappings(agentRegistrationId)
      .filter(
        (mapping) =>
          mapping.kind === 'cwd' &&
          this.normalizeCwdKey(mapping.key, { rejectEmpty: true }) === canonicalCwd,
      );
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
