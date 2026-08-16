import { createHash, randomUUID } from 'node:crypto';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import {
  EVIDENCE_ANSWER_MODEL_PURPOSE,
} from '../modules/context/evidence-answer-model-port.js';
import {
  buildProfileSmokeRequest,
  type CognitionModelPort,
} from '../modules/cognition/cognition-model-port.js';
import {
  COGNITION_CONSOLIDATION_MODEL_PURPOSE,
  COGNITION_INTERPRETATION_MODEL_PURPOSE,
} from '../modules/cognition/cognition-contract.js';
import {
  exactEligibleDataUseGrant,
  type DataEligibilityPort,
} from '../modules/data-lifecycle/data-lifecycle.js';
import {
  EMBEDDING_INDEX_MODEL_PURPOSE,
  EMBEDDING_QUERY_MODEL_PURPOSE,
  type EmbeddingModelPort,
} from '../modules/context/embedding-model-port.js';
import { createOpaqueModelRequestAliases } from '../modules/context/opaque-model-request-alias.js';
import {
  RERANK_MODEL_PURPOSE,
  type RerankerModelPort,
} from '../modules/context/reranker-model-port.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  canonicalModelDestinationJson,
  type ModelDestinationPolicy,
  type ModelProfileLimits,
  type ModelRole,
} from '../modules/user-control/user-control-contract.js';
import {
  ModelProfileUnknown,
  ModelProfileUpdateConflict,
} from '../modules/user-control/user-control.js';
import type {
  CognitionModelProfile,
  UserControl,
} from '../modules/user-control/user-control.js';
import { canonicalJson } from '../support/canonical-json.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';

/** A model profile as the browser Settings role card renders it. */
export type ModelProcessingPurpose =
  | 'COGNITION_INTERPRETATION'
  | 'COGNITION_CONSOLIDATION'
  | 'EMBEDDING_INDEX'
  | 'EMBEDDING_QUERY'
  | 'RERANK'
  | 'EVIDENCE_ANSWER';

export interface ModelProfileView {
  readonly profileId: string;
  readonly role: ModelRole;
  readonly adapterKind: 'OPENAI_COMPATIBLE';
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly destination: ModelDestinationPolicy;
  readonly destinationFingerprint: string;
  readonly credentialSet: boolean;
  readonly credentialFingerprint: string | null;
  readonly limits: ModelProfileLimits;
  readonly capabilityFingerprint: string | null;
  readonly state: 'candidate' | 'verified' | 'active';
  readonly generation: number;
  /** Smoke timestamp of the valid verification receipt (null while unverified). */
  readonly verifiedAtMs: number | null;
  /** Active only: exact remote purposes currently granted (null otherwise). */
  readonly remoteProcessingGrants: readonly ModelProcessingPurpose[] | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type ModelProfileCredentialCommand =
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
  destination: ModelDestinationPolicy;
  inputBudgetTokens: number;
  outputBudgetTokens: number;
}) => CognitionModelPort;

export type EmbeddingModelAdapterFactory = (input: {
  endpointUrl: string;
  modelId: string;
  credentialSecret: string | null;
  destination: ModelDestinationPolicy;
  dimension: number;
}) => EmbeddingModelPort;

export type RerankerModelAdapterFactory = (input: {
  endpointUrl: string;
  modelId: string;
  credentialSecret: string | null;
  destination: ModelDestinationPolicy;
}) => RerankerModelPort;

const MODEL_PURPOSES_BY_ROLE = {
  LLM: [
    COGNITION_INTERPRETATION_MODEL_PURPOSE,
    COGNITION_CONSOLIDATION_MODEL_PURPOSE,
    EVIDENCE_ANSWER_MODEL_PURPOSE,
  ],
  EMBEDDING: [EMBEDDING_INDEX_MODEL_PURPOSE, EMBEDDING_QUERY_MODEL_PURPOSE],
  RERANKER: [RERANK_MODEL_PURPOSE],
} as const satisfies Record<ModelRole, readonly ModelProcessingPurpose[]>;

export function modelPurposesForProfileRole(role: ModelRole): readonly ModelProcessingPurpose[] {
  return MODEL_PURPOSES_BY_ROLE[role];
}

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

/** What the smoke proved: destination, model identity and declared budgets. */
function capabilityFingerprintOf(profile: CognitionModelProfile): string {
  return `sha256:${createHash('sha256').update(canonicalJson({
    adapterKind: profile.adapterKind,
    destination: canonicalModelDestinationJson(profile.destination),
    modelId: profile.modelId,
    limits: profile.limits,
  }), 'utf8').digest('hex')}`;
}

/**
 * Model profile coordination (P2-02A): per-role candidate editing, the
 * synthetic structured-output smoke and activation. The secret only ever
 * enters the SecureCredentialStore; SQLite keeps the account reference and
 * the irreversible fingerprint. Smoke never activates and activation never
 * creates a DataUse grant; a failed activation keeps the old active.
 */
export class ModelProfileService {
  constructor(
    private readonly dependencies: {
      userControl: UserControl;
      dataLifecycle: DataEligibilityPort;
      credentials: SecureCredentialStore;
      credentialServiceFor: (role: ModelRole) => string;
      credentialAccountFor: (
        role: ModelRole,
        profileId: string,
        credentialVersionId: string,
      ) => string;
      /** F1-06: activation re-checks the AUTO floor with the effective reserves. */
      distillationReserves: () => {
        readonly systemReserveTokens: number;
        readonly outputReserveTokens: number;
      };
      cognitionAdapterFactory: CognitionModelAdapterFactory;
      embeddingAdapterFactory: EmbeddingModelAdapterFactory;
      rerankerAdapterFactory: RerankerModelAdapterFactory;
    },
  ) {}

  /**
   * The working profile for one role's Settings card: the latest pending
   * candidate or verified profile, otherwise the active profile, otherwise
   * null. A verified profile must remain visible so Settings can activate it.
   */
  currentModelProfile(role: ModelRole): ModelProfileView | null {
    const profiles = this.dependencies.userControl
      .listCognitionModelProfiles()
      .filter((profile) => profile.role === role);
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
  async saveModelProfile(input: {
    profileId?: string | undefined;
    expectedGeneration?: number | undefined;
    role: ModelRole;
    endpointUrl: string;
    modelId: string;
    credential: ModelProfileCredentialCommand;
    limits: ModelProfileLimits;
  }): Promise<ModelProfileView> {
    if (input.limits.kind !== input.role) {
      throw new ModelProfileStateInvalid('the role and limits kind must match');
    }
    const { credentials, credentialServiceFor, credentialAccountFor } = this.dependencies;
    const credentialService = credentialServiceFor(input.role);
    const profileId = input.profileId ?? randomUUID();
    const existing =
      input.profileId === undefined
        ? null
        : (this.dependencies.userControl
            .listCognitionModelProfiles()
            .find((profile) => profile.profileId === input.profileId) ?? null);
    if (input.profileId !== undefined) {
      if (existing === null) throw new ModelProfileUnknown(input.profileId);
      if (
        input.expectedGeneration === undefined ||
        input.expectedGeneration !== existing.generation
      ) {
        throw new ModelProfileGenerationConflict(input.profileId);
      }
    }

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
      credentialRef = credentialAccountFor(input.role, profileId, randomUUID());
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
        expectedGeneration: input.expectedGeneration,
        createId: input.profileId === undefined ? profileId : undefined,
        role: input.role,
        endpointUrl: input.endpointUrl,
        modelId: input.modelId,
        credentialRef,
        credentialFingerprint,
        limits: input.limits,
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
      const surfacedError = error instanceof ModelProfileUpdateConflict
        ? new ModelProfileGenerationConflict(error.profileId)
        : error;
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
          throw new AggregateError(
            [surfacedError, cleanupError],
            'profile save failed; new credential cleanup is pending',
          );
        }
      }
      throw surfacedError;
    }
  }

  /**
   * The synthetic structured-output smoke: built-in synthetic span/revision
   * IDs only, never user content. On success the verification receipt is
   * written with a generation CAS and the proven capability fingerprint; on
   * failure the profile stays exactly as it was. Smoke never activates
   * anything and never creates a DataUse grant — a smoke still sends only
   * synthetic text to the frozen HTTPS destination.
   */
  async smokeModelProfile(input: {
    role: ModelRole;
    profileId: string;
    expectedGeneration?: number | undefined;
  }): Promise<ModelProfileView> {
    const profile = this.requireProfile(input.profileId);
    if (profile.role !== input.role) {
      throw new ModelProfileStateInvalid('the command role does not own this profile');
    }
    if (profile.state !== 'candidate' && profile.state !== 'verified') {
      throw new ModelProfileStateInvalid('only a candidate or verified profile can be smoked');
    }
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== profile.generation) {
      throw new ModelProfileGenerationConflict(input.profileId);
    }
    let credentialSecret: string | null = null;
    if (profile.credentialRef !== null) {
      credentialSecret = await this.dependencies.credentials.read(
        this.dependencies.credentialServiceFor(profile.role),
        profile.credentialRef,
      );
      if (credentialSecret === null) {
        throw new ModelCredentialMissing();
      }
    }
    const callOptions = {
      deadlineMs: Date.now() + profile.limits.timeoutMs,
      signal: new AbortController().signal,
    };
    if (profile.limits.kind === 'LLM') {
      const adapter = this.dependencies.cognitionAdapterFactory({
        endpointUrl: profile.endpointUrl,
        modelId: profile.modelId,
        credentialSecret,
        destination: profile.destination,
        inputBudgetTokens: profile.limits.inputBudgetTokens,
        outputBudgetTokens: profile.limits.outputBudgetTokens,
      });
      await adapter.interpret(buildProfileSmokeRequest(randomUUID()), callOptions);
    } else if (profile.limits.kind === 'EMBEDDING') {
      const adapter = this.dependencies.embeddingAdapterFactory({
        endpointUrl: profile.endpointUrl,
        modelId: profile.modelId,
        credentialSecret,
        destination: profile.destination,
        dimension: profile.limits.dimension,
      });
      await adapter.embed('sapilume synthetic embedding smoke v1', callOptions);
    } else {
      const aliases = createOpaqueModelRequestAliases(2);
      const order = await this.dependencies.rerankerAdapterFactory({
        endpointUrl: profile.endpointUrl,
        modelId: profile.modelId,
        credentialSecret,
        destination: profile.destination,
      }).rerank({
        query: 'sapilume synthetic reranker smoke v1',
        candidates: [
          { alias: aliases[0]!, text: 'synthetic relevant candidate' },
          { alias: aliases[1]!, text: 'synthetic less relevant candidate' },
        ],
      }, callOptions);
      if (order.length !== 2) {
        throw new ModelProfileStateInvalid('reranker smoke did not return the exact candidate set');
      }
    }
    const verified = this.dependencies.userControl.markCognitionModelProfileVerified({
      profileId: profile.profileId,
      expectedGeneration: profile.generation,
      smokedAtMs: Date.now(),
      capabilityFingerprint: capabilityFingerprintOf(profile),
    });
    return this.toView(verified);
  }

  /**
   * Activates a verified profile: checks the candidate generation, the
   * same-generation receipt and the AUTO capability floor. A failed
   * activation keeps the old active; exactly one active per role exists
   * after a success. No DataUse grant is created here — an active profile
   * without an exact grant reports MODEL_PERMISSION_REQUIRED to real work.
   */
  async activateModelProfile(input: {
    role: ModelRole;
    profileId: string;
    expectedGeneration: number;
  }): Promise<ModelProfileView> {
    const profile = this.requireProfile(input.profileId);
    if (profile.role !== input.role) {
      throw new ModelProfileStateInvalid('the command role does not own this profile');
    }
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
    if (profile.limits.kind === 'LLM') {
      const reserves = this.dependencies.distillationReserves();
      if (
        effectiveAutoInputTokens(
          profile.limits.inputBudgetTokens,
          reserves.systemReserveTokens,
          reserves.outputReserveTokens,
        ) < MIN_EFFECTIVE_INPUT_TOKENS
      ) {
        throw new ModelContextCapabilityInsufficient(input.profileId);
      }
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

  /** Exact-purpose grant hints, resolved against the real DataLifecycle truth. */
  private remoteProcessingGrants(profile: CognitionModelProfile): ModelProfileView['remoteProcessingGrants'] {
    if (profile.state !== 'active') {
      return null;
    }
    return modelPurposesForProfileRole(profile.role).filter((modelPurpose) => exactEligibleDataUseGrant(
      this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: this.dependencies.userControl.getState().userId,
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: profile.profileId,
          profileGeneration: profile.generation,
          modelRole: profile.role,
          modelPurpose,
          destinationFingerprint: modelDestinationFingerprint(profile.destination),
        }),
      }),
    ) !== null);
  }

  private toView(profile: CognitionModelProfile): ModelProfileView {
    if (profile.state === 'retired') {
      // Retired profiles are history: the working card never renders them.
      throw new ModelProfileUnknown(profile.profileId);
    }
    return {
      profileId: profile.profileId,
      role: profile.role,
      adapterKind: profile.adapterKind,
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      destination: profile.destination,
      destinationFingerprint: modelDestinationFingerprint(profile.destination),
      credentialSet: profile.credentialRef !== null,
      credentialFingerprint: profile.credentialFingerprint,
      limits: profile.limits,
      capabilityFingerprint: profile.capabilityFingerprint,
      state: profile.state,
      generation: profile.generation,
      verifiedAtMs:
        profile.state === 'verified' || profile.state === 'active' ? profile.updatedAtMs : null,
      remoteProcessingGrants: this.remoteProcessingGrants(profile),
      createdAtMs: profile.createdAtMs,
      updatedAtMs: profile.updatedAtMs,
    };
  }
}
