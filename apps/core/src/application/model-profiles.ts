import { createHash, randomUUID } from 'node:crypto';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import {
  buildProfileSmokeRequest,
  type CognitionModelPort,
} from '../modules/cognition/cognition-model-port.js';
import type { DataEligibilityPort } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { ModelProfileUnknown } from '../modules/user-control/user-control.js';
import type {
  CognitionModelProfile,
  UserControl,
} from '../modules/user-control/user-control.js';

/** The LLM profile as the browser Settings model card renders it. */
export interface LlmModelProfileView {
  readonly profileId: string;
  readonly adapterKind: 'OPENAI_COMPATIBLE';
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly processingLocation: 'LOCAL' | 'REMOTE';
  readonly credentialSet: boolean;
  readonly credentialFingerprint: string | null;
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
  readonly state: 'candidate' | 'verified' | 'active';
  readonly generation: number;
  /** Smoke timestamp of the valid verification receipt (null while unverified). */
  readonly verifiedAtMs: number | null;
  /** REMOTE active only: whether an exact model-processing grant matches (null otherwise). */
  readonly remoteProcessingGranted: boolean | null;
  /** LOCAL active only: whether an exact model-processing grant matches (null otherwise). */
  readonly localProcessingGranted: boolean | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type LlmProfileCredentialCommand =
  | { readonly action: 'keep' }
  | { readonly action: 'set'; readonly secret: string }
  | { readonly action: 'clear' };

export class ModelCredentialUnknown extends Error {
  readonly code = 'MODEL_CREDENTIAL_UNKNOWN';

  constructor() {
    super('credential action "keep" requires an existing profile');
    this.name = 'ModelCredentialUnknown';
  }
}

export class ModelCredentialMissing extends Error {
  readonly code = 'MODEL_CREDENTIAL_MISSING';

  constructor() {
    super('the profile references a credential the store no longer holds');
    this.name = 'ModelCredentialMissing';
  }
}

export class ModelProfileStateInvalid extends Error {
  readonly code = 'MODEL_PROFILE_STATE_INVALID';

  constructor(detail: string) {
    super(`The profile state does not allow this command: ${detail}`);
    this.name = 'ModelProfileStateInvalid';
  }
}

export class ModelProfileGenerationConflict extends Error {
  readonly code = 'MODEL_PROFILE_GENERATION_CONFLICT';

  constructor(readonly profileId: string) {
    super('The profile changed since the caller read it; reload and retry');
    this.name = 'ModelProfileGenerationConflict';
  }
}

export class ModelProfileVerificationStale extends Error {
  readonly code = 'MODEL_PROFILE_VERIFICATION_STALE';

  constructor(readonly profileId: string) {
    super('No valid same-generation smoke receipt exists; run the synthetic test first');
    this.name = 'ModelProfileVerificationStale';
  }
}

export class ModelContextCapabilityInsufficient extends Error {
  readonly code = 'MODEL_CONTEXT_CAPABILITY_INSUFFICIENT';

  constructor(readonly profileId: string) {
    super('The declared context window cannot hold the minimum effective input');
    this.name = 'ModelContextCapabilityInsufficient';
  }
}

/** The adapter factory the composition wires; the service stays adapter-agnostic. */
export type CognitionModelAdapterFactory = (input: {
  endpointUrl: string;
  modelId: string;
  credentialSecret: string | null;
  inputBudgetTokens: number;
  outputBudgetTokens: number;
}) => CognitionModelPort;

/** AUTO token formula (plan §9.5): the F1-06 distillation.* keys own the constants. */
export {
  AUTO_OUTPUT_RESERVE_TOKENS,
  AUTO_SYSTEM_RESERVE_TOKENS,
  AUTO_TARGET_INPUT_CAP_TOKENS,
  MIN_EFFECTIVE_INPUT_TOKENS,
  distillationAutoTargetTokens,
} from '../modules/cognition/distillation-configuration.js';
import {
  AUTO_OUTPUT_RESERVE_TOKENS,
  AUTO_SYSTEM_RESERVE_TOKENS,
  MIN_EFFECTIVE_INPUT_TOKENS,
  distillationAutoTargetTokens,
} from '../modules/cognition/distillation-configuration.js';

/**
 * The AUTO effective input of a context window under the given reserves
 * (defaults until a distillation.* override exists).
 */
export function effectiveAutoInputTokens(
  contextWindowTokens: number,
  systemReserveTokens: number = AUTO_SYSTEM_RESERVE_TOKENS,
  outputReserveTokens: number = AUTO_OUTPUT_RESERVE_TOKENS,
): number {
  return distillationAutoTargetTokens(
    contextWindowTokens,
    systemReserveTokens,
    outputReserveTokens,
  );
}

function fingerprintOf(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

/**
 * LLM profile coordination (F1-04): candidate editing, the synthetic
 * structured-output smoke and activation. The secret only ever enters the
 * SecureCredentialStore; SQLite keeps the account reference and the
 * irreversible fingerprint. Smoke never activates and activation never
 * creates a DataUse grant; a failed activation keeps the old active.
 */
export class ModelProfileService {
  constructor(
    private readonly dependencies: {
      userControl: UserControl;
      dataLifecycle: DataEligibilityPort;
      credentials: SecureCredentialStore;
      credentialService: string;
      credentialAccountFor: (profileId: string, credentialVersionId: string) => string;
      modelTimeoutMs: () => number;
      /** F1-06: activation re-checks the AUTO floor with the effective reserves. */
      distillationReserves: () => {
        readonly systemReserveTokens: number;
        readonly outputReserveTokens: number;
      };
      adapterFactory: CognitionModelAdapterFactory;
    },
  ) {}

  /**
   * The working profile for the Settings model card: the latest pending
   * candidate or verified profile, otherwise the active profile, otherwise
   * null. A verified profile must remain visible so Settings can activate it.
   */
  currentLlmProfile(): LlmModelProfileView | null {
    const profiles = this.dependencies.userControl.listCognitionModelProfiles();
    const pending = profiles
      .filter((profile) => profile.state === 'candidate' || profile.state === 'verified')
      .sort((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
    const current = pending ?? profiles.find((profile) => profile.state === 'active') ?? null;
    return current === null ? null : this.toView(current);
  }

  /**
   * Creates or edits the candidate. A new credential is stored before the
   * profile row commits; on a profile failure the fresh secret is removed
   * again. Editing a verified or active profile returns it to candidate and
   * bumps the generation. The secret is never returned or logged.
   */
  async saveLlmProfile(input: {
    profileId?: string | undefined;
    endpointUrl: string;
    modelId: string;
    credential: LlmProfileCredentialCommand;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
  }): Promise<LlmModelProfileView> {
    const { credentials, credentialService, credentialAccountFor } = this.dependencies;
    const profileId = input.profileId ?? randomUUID();
    const existing =
      input.profileId === undefined
        ? null
        : (this.dependencies.userControl
            .listCognitionModelProfiles()
            .find((profile) => profile.profileId === input.profileId) ?? null);

    let credentialRef: string | null = null;
    let credentialFingerprint: string | null = null;
    let storedNewSecret = false;
    if (input.credential.action === 'keep') {
      if (existing === null) {
        throw new ModelCredentialUnknown();
      }
      credentialRef = existing.credentialRef;
      credentialFingerprint = existing.credentialFingerprint;
    } else if (input.credential.action === 'set') {
      credentialRef = credentialAccountFor(profileId, randomUUID());
      await credentials.create(credentialService, credentialRef, input.credential.secret);
      storedNewSecret = true;
      credentialFingerprint = fingerprintOf(input.credential.secret);
    }
    const oldCredentialRef = existing?.credentialRef ?? null;
    const cleanup = oldCredentialRef !== null && oldCredentialRef !== credentialRef
      ? {
          cleanupId: randomUUID(),
          service: credentialService,
          account: oldCredentialRef,
          ownerId: profileId,
          createdAtMs: Date.now(),
        }
      : null;

    try {
      const saved = this.dependencies.userControl.saveCognitionModelProfileCandidate({
        profileId: input.profileId,
        createId: input.profileId === undefined ? profileId : undefined,
        endpointUrl: input.endpointUrl,
        modelId: input.modelId,
        credentialRef,
        credentialFingerprint,
        inputBudgetTokens: input.inputBudgetTokens,
        outputBudgetTokens: input.outputBudgetTokens,
        credentialCleanup: cleanup,
      });
      if (cleanup !== null) {
        try {
          await credentials.delete(credentialService, cleanup.account);
          this.dependencies.userControl.completeCredentialCleanup(cleanup.cleanupId);
        } catch {
          // The committed profile remains authoritative; the durable
          // UserControl cleanup operation retries this external side effect.
        }
      }
      return this.toView(saved);
    } catch (error) {
      if (storedNewSecret && credentialRef !== null) {
        try {
          await credentials.delete(credentialService, credentialRef);
        } catch (cleanupError) {
          this.dependencies.userControl.enqueueCredentialCleanup({
            cleanupId: randomUUID(),
            service: credentialService,
            account: credentialRef,
            ownerId: profileId,
            createdAtMs: Date.now(),
          });
          throw new AggregateError([error, cleanupError], 'profile save failed; new credential cleanup is pending');
        }
      }
      throw error;
    }
  }

  /**
   * The synthetic structured-output smoke (plan §9.3): built-in synthetic
   * span/revision IDs only, never user content. On success the verification
   * receipt is written with a generation CAS; on failure the profile stays
   * exactly as it was. Smoke never activates anything and never creates a
   * DataUse grant — a REMOTE smoke still sends only synthetic text.
   */
  async smokeLlmProfile(input: {
    profileId: string;
    expectedGeneration?: number | undefined;
  }): Promise<LlmModelProfileView> {
    const profile = this.requireProfile(input.profileId);
    if (profile.state !== 'candidate' && profile.state !== 'verified') {
      throw new ModelProfileStateInvalid('only a candidate or verified profile can be smoked');
    }
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== profile.generation) {
      throw new ModelProfileGenerationConflict(input.profileId);
    }
    let credentialSecret: string | null = null;
    if (profile.credentialRef !== null) {
      credentialSecret = await this.dependencies.credentials.read(
        this.dependencies.credentialService,
        profile.credentialRef,
      );
      if (credentialSecret === null) {
        throw new ModelCredentialMissing();
      }
    }
    const adapter = this.dependencies.adapterFactory({
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      credentialSecret,
      inputBudgetTokens: profile.inputBudgetTokens,
      outputBudgetTokens: profile.outputBudgetTokens,
    });
    const timeoutMs = this.dependencies.modelTimeoutMs();
    // The call never holds a SQLite transaction and only synthetic text
    // leaves the process; adapter failures propagate as classified errors.
    await adapter.interpret(buildProfileSmokeRequest(randomUUID()), {
      deadlineMs: Date.now() + timeoutMs,
      signal: new AbortController().signal,
    });
    const verified = this.dependencies.userControl.markCognitionModelProfileVerified({
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
      smokedAtMs: Date.now(),
    });
    return this.toView(verified);
  }

  /**
   * Activates a verified profile: checks the candidate generation, the
   * same-generation receipt and the AUTO capability floor. A failed
   * activation keeps the old active; exactly one active exists after a
   * success. No DataUse grant is created here — a REMOTE active without an
   * exact grant reports MODEL_PERMISSION_REQUIRED to real MODEL work.
   */
  async activateLlmProfile(input: {
    profileId: string;
    expectedGeneration: number;
  }): Promise<LlmModelProfileView> {
    const profile = this.requireProfile(input.profileId);
    if (input.expectedGeneration !== profile.generation) {
      throw new ModelProfileGenerationConflict(input.profileId);
    }
    if (profile.state === 'active') {
      // Re-activating the already-active profile at the same generation is an idempotent read.
      return this.toView(profile);
    }
    if (profile.state !== 'verified') {
      throw new ModelProfileVerificationStale(input.profileId);
    }
    const reserves = this.dependencies.distillationReserves();
    if (
      effectiveAutoInputTokens(
        profile.inputBudgetTokens,
        reserves.systemReserveTokens,
        reserves.outputReserveTokens,
      ) < MIN_EFFECTIVE_INPUT_TOKENS
    ) {
      throw new ModelContextCapabilityInsufficient(input.profileId);
    }
    const activated = this.dependencies.userControl.activateCognitionModelProfile({
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
    });
    return this.toView(activated);
  }

  private requireProfile(profileId: string): CognitionModelProfile {
    const profile =
      this.dependencies.userControl
        .listCognitionModelProfiles()
        .find((candidate) => candidate.profileId === profileId) ?? null;
    if (profile === null) {
      throw new ModelProfileUnknown(profileId);
    }
    return profile;
  }

  /** The REMOTE grant hint, resolved against the real scoped eligibility truth. */
  private remoteProcessingGranted(profile: CognitionModelProfile): boolean | null {
    if (profile.state !== 'active' || profile.processingLocation !== 'REMOTE') {
      return null;
    }
    return this.processingGranted(profile, 'REMOTE');
  }

  /** The LOCAL grant fact (F1-06): real LOCAL work runs only with an exact grant. */
  private localProcessingGranted(profile: CognitionModelProfile): boolean | null {
    if (profile.state !== 'active' || profile.processingLocation !== 'LOCAL') {
      return null;
    }
    return this.processingGranted(profile, 'LOCAL');
  }

  private processingGranted(
    profile: CognitionModelProfile,
    processingLocation: 'LOCAL' | 'REMOTE',
  ): boolean {
    return this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      userId: this.dependencies.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation,
        provider: profile.profileId,
        profileGeneration: profile.generation,
      }),
    }).eligible;
  }

  private toView(profile: CognitionModelProfile): LlmModelProfileView {
    if (profile.state === 'retired') {
      // Retired profiles are history: the working card never renders them.
      throw new ModelProfileUnknown(profile.profileId);
    }
    return {
      profileId: profile.profileId,
      adapterKind: profile.adapterKind,
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      processingLocation: profile.processingLocation,
      credentialSet: profile.credentialRef !== null,
      credentialFingerprint: profile.credentialFingerprint,
      inputBudgetTokens: profile.inputBudgetTokens,
      outputBudgetTokens: profile.outputBudgetTokens,
      state: profile.state,
      generation: profile.generation,
      verifiedAtMs:
        profile.state === 'verified' || profile.state === 'active' ? profile.updatedAtMs : null,
      remoteProcessingGranted: this.remoteProcessingGranted(profile),
      localProcessingGranted: this.localProcessingGranted(profile),
      createdAtMs: profile.createdAtMs,
      updatedAtMs: profile.updatedAtMs,
    };
  }
}
