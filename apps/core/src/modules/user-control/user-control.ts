import { randomUUID } from 'node:crypto';
import {
  classifyModelEndpoint,
  PRIMARY_AGENT_INSTANCE_KEY,
  type AgentInstanceKey,
  type AgentConnection,
  type AgentConnectionPreference,
  type CognitionModelProfile,
  type LocalAgentBinding,
  type Locale,
  type ModelProcessingLocation,
  type OnboardingStep,
  type SupportedAgentType,
  type UserControlState,
} from './user-control-contract.js';

export type { CognitionModelProfile } from './user-control-contract.js';

export type { UserControlState } from './user-control-contract.js';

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
}

/**
 * Narrow synchronous query port for other modules (v2.2
 * UserControlAccessPort). It never hands out mutable state.
 */
export interface UserControlAccessSnapshot {
  readonly userId: string;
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
    expectedGeneration: number;
    credentialCleanup: CredentialCleanupRequest | null;
  }): number | null;
  transitionProfileToVerified(input: {
    profileId: string;
    expectedGeneration: number;
    smokedAtMs: number;
  }): boolean;
  activateProfile(input: { profileId: string; expectedGeneration: number }): boolean;
  enqueueCredentialCleanup(input: CredentialCleanupRequest): void;
  completeCredentialCleanup(cleanupId: string, completedAtMs: number): boolean;
  claimCredentialCleanups(nowMs: number, limit: number, leaseMs: number): CredentialCleanupClaim[];
  findClaimedCredentialCleanup(claimToken: string): CredentialCleanupClaim | null;
  renewCredentialCleanupClaim(claimToken: string, leaseUntilMs: number): boolean;
  completeCredentialCleanupClaim(claimToken: string, completedAtMs: number): boolean;
  failCredentialCleanupClaim(input: {
    claimToken: string;
    failedAtMs: number;
    errorCode: string;
    nextDueAtMs: number | null;
  }): boolean;
  recoverExpiredCredentialCleanupClaims(nowMs: number): number;
}

export interface CredentialCleanupRequest {
  readonly cleanupId: string;
  readonly service: string;
  readonly account: string;
  readonly ownerId: string;
  readonly createdAtMs: number;
}

export interface CredentialCleanupClaim extends CredentialCleanupRequest {
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly attemptCount: number;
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

/**
 * UserControl: the single local user, locale, onboarding, Agent registration,
 * binding authorization and non-secret model-profile metadata.
 */
export class UserControl implements UserControlAccessPort {
  constructor(
    private readonly repository: UserControlRepository,
    private readonly modelProfiles: ModelProfileRepository | null = null,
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
    credentialCleanup?: CredentialCleanupRequest | null;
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
      input.modelId.trim().length === 0
    ) {
      throw new ModelProfileEndpointInvalid('budgets are outside their bounds');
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
      expectedGeneration: existing.generation,
      credentialCleanup: input.credentialCleanup ?? null,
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

  completeCredentialCleanup(cleanupId: string): void {
    if (!this.requireModelProfiles().completeCredentialCleanup(cleanupId, Date.now())) {
      throw new UserControlStateCorrupt();
    }
  }

  enqueueCredentialCleanup(input: CredentialCleanupRequest): void {
    this.requireModelProfiles().enqueueCredentialCleanup(input);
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
    return { userId: state.userId };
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
