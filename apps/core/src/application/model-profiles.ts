import { createHash, randomUUID } from 'node:crypto';
import { buildProblemAnalysisRequest, type ProblemAnalysisModelPort, type ProblemAnalysisResult } from '../modules/action/problem-analysis-model.js';
import { buildProfileSmokeRequest, type CognitionModelPort } from '../modules/cognition/cognition-model-port.js';
import { distillationAutoTargetTokens, MIN_EFFECTIVE_INPUT_TOKENS } from '../modules/cognition/distillation-configuration.js';
import type { ReviewQuestionResult } from '../modules/cognition/review-question-contract.js';
import { reviewQuestionIntent } from '../modules/cognition/review-question-selection.js';
import { type EmbeddingModelPort } from '../modules/context/embedding-model-port.js';
import { createOpaqueModelRequestAliases } from '../modules/context/opaque-model-request-alias.js';
import { type RerankerModelPort } from '../modules/context/reranker-model-port.js';
import { buildTaskQuery } from '../modules/context/task-query.js';
import {
  applyTaskQueryInterpretation,
  TASK_QUERY_PROMPT_VERSION,
  type TaskQueryInterpretation,
  type TaskQueryModelPort,
} from '../modules/context/task-query-model.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { type DataEligibilityPort, type DataUseGrant, dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { buildCapabilityBuildSmokeRequest, type CapabilityBuildModelPort, type CapabilityBuildResult } from '../modules/evolution/capability-build-model.js';
import { type ModelProcessingPurpose, modelPurposesForProfileRole } from '../modules/user-control/model-purpose-catalog.js';
import type { CognitionModelProfile, UserControl } from '../modules/user-control/user-control.js';
import { ModelProfileUnknown, ModelProfileUpdateConflict } from '../modules/user-control/user-control.js';
import {
  canonicalModelDestinationJson,
  type LlmStructuredOutputMode,
  type ModelAdapterKind,
  type ModelDestinationPolicy,
  type ModelProfileLimits,
  type ModelRole,
} from '../modules/user-control/user-control-contract.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJson } from '../support/canonical-json.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';

export { type ModelProcessingPurpose, modelPurposesForProfileRole } from '../modules/user-control/model-purpose-catalog.js';

type PurposePreviewResults = {
  PROBLEM_ANALYSIS: ProblemAnalysisResult;
  TASK_QUERY_INTERPRETATION: TaskQueryInterpretation;
  REVIEW_QUESTION: ReviewQuestionResult;
  CAPABILITY_BUILD:
    | Exclude<CapabilityBuildResult, { readonly kind: 'BUILT' }>
    | {
        readonly kind: 'BUILT';
        readonly title: string;
        readonly changeExplanation: string;
        readonly nodeCount: number;
        readonly programCount: number;
      };
};
type PurposePreviewInput<P extends keyof PurposePreviewResults = keyof PurposePreviewResults> = {
  readonly profileId: string;
  readonly expectedGeneration: number;
  readonly purpose: P;
};

export interface ModelProfileView {
  readonly profileId: string;
  readonly role: ModelRole;
  readonly adapterKind: ModelAdapterKind;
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
  /** Exact remote purposes currently granted, including preauthorization on verified profiles. */
  readonly remoteProcessingGrants: readonly ModelProcessingPurpose[] | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ModelRoleProfilesView {
  readonly active: ModelProfileView | null;
  readonly backups: readonly ModelProfileView[];
}

export type ModelProfileCredentialCommand = { readonly action: 'keep' } | { readonly action: 'set'; readonly secret: string } | { readonly action: 'clear' };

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
  adapterKind?: ModelAdapterKind | undefined;
  structuredOutput?: LlmStructuredOutputMode | undefined;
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

function fingerprintOf(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

/** What the smoke proved: destination, model identity and declared budgets. */
function capabilityFingerprintOf(profile: CognitionModelProfile): string {
  return `sha256:${createHash('sha256')
    .update(
      canonicalJson({
        adapterKind: profile.adapterKind,
        destination: canonicalModelDestinationJson(profile.destination),
        modelId: profile.modelId,
        limits: profile.limits,
      }),
      'utf8',
    )
    .digest('hex')}`;
}

/**
 * Coordinates model profiles, synthetic verification, and explicit activation.
 * LLM keeps one active profile and at most two backups. Secrets live only in
 * SecureCredentialStore; SQLite keeps their account references and fingerprints.
 * Verification never activates or grants remote data use.
 */
export class ModelProfileService {
  constructor(
    private readonly dependencies: {
      userControl: UserControl;
      dataLifecycle: DataEligibilityPort & Pick<DataLifecycle, 'listCurrentGrantedGrants'>;
      credentials: SecureCredentialStore;
      credentialServiceFor: (role: ModelRole) => string;
      credentialAccountFor: (role: ModelRole, profileId: string, credentialVersionId: string) => string;
      /** F1-06: activation re-checks the AUTO floor with the effective reserves. */
      distillationReserves: () => {
        readonly systemReserveTokens: number;
        readonly outputReserveTokens: number;
      };
      cognitionAdapterFactory: CognitionModelAdapterFactory;
      problemAnalysisAdapterFactory?: ((input: Parameters<CognitionModelAdapterFactory>[0]) => ProblemAnalysisModelPort) | undefined;
      capabilityBuildAdapterFactory?: ((input: Parameters<CognitionModelAdapterFactory>[0]) => CapabilityBuildModelPort) | undefined;
      taskQueryAdapterFactory?: ((input: Parameters<CognitionModelAdapterFactory>[0]) => TaskQueryModelPort) | undefined;
      embeddingAdapterFactory: EmbeddingModelAdapterFactory;
      rerankerAdapterFactory: RerankerModelAdapterFactory;
      transact: <T>(operation: () => T) => T;
      onEvidenceAnswerAvailabilityChanged: () => void;
      onManualLlmChanged?: (() => void) | undefined;
      onLlmProfileChanged?: ((profileId: string) => void) | undefined;
      approvedRetiredModelProfile?: ((profileId: string, generation: number, credentialFingerprint: string | null) => boolean) | undefined;
    },
  ) {}

  /** The role view keeps production active separate from unactivated profiles. */
  modelRoleProfiles(role: ModelRole): ModelRoleProfilesView {
    const profiles = this.dependencies.userControl.listCognitionModelProfiles().filter((profile) => profile.role === role);
    const active = profiles.find((profile) => profile.state === 'active') ?? null;
    const backups = profiles.filter((profile) => profile.state === 'candidate' || profile.state === 'verified');
    const grants = profiles.some((profile) => profile.state === 'active' || profile.state === 'verified')
      ? this.dependencies.dataLifecycle.listCurrentGrantedGrants('MODEL_PROCESSING', this.dependencies.userControl.getState().userId)
      : [];
    return { active: active === null ? null : this.toView(active, grants), backups: backups.map((profile) => this.toView(profile, grants)) };
  }

  /** Exact read never substitutes another role or profile. */
  modelProfileById(role: ModelRole, profileId: string): ModelProfileView {
    const profile = this.requireProfile(profileId);
    if (profile.role !== role || profile.state === 'retired') throw new ModelProfileUnknown(profileId);
    return this.toView(profile);
  }

  /**
   * Creates or edits the candidate. A new credential is stored before the
   * profile row commits; on a profile failure the fresh secret is removed
   * again. Editing a verified or active profile returns it to candidate and
   * bumps the generation. The secret is never returned or logged.
   */
  async saveModelProfile(input: {
    adapterKind?: ModelAdapterKind | undefined;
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
        : (this.dependencies.userControl.listCognitionModelProfiles().find((profile) => profile.profileId === input.profileId) ?? null);
    if (input.profileId !== undefined) {
      if (existing === null) throw new ModelProfileUnknown(input.profileId);
      if (input.expectedGeneration === undefined || input.expectedGeneration !== existing.generation) {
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
    const cleanup =
      oldCredentialRef !== null && oldCredentialRef !== credentialRef
        ? {
            cleanupId: randomUUID(),
            service: credentialService,
            account: oldCredentialRef,
            ownerId: profileId,
            createdAtMs: Date.now(),
          }
        : null;

    try {
      const saved = this.dependencies.transact(() => {
        const before =
          existing === null ? null : this.dependencies.userControl.listCognitionModelProfiles().find((profile) => profile.profileId === existing.profileId);
        const result = this.dependencies.userControl.saveCognitionModelProfileCandidate({
          profileId: input.profileId,
          expectedGeneration: input.expectedGeneration,
          createId: input.profileId === undefined ? profileId : undefined,
          role: input.role,
          adapterKind: input.adapterKind,
          endpointUrl: input.endpointUrl,
          modelId: input.modelId,
          credentialRef,
          credentialFingerprint,
          limits: input.limits,
          credentialCleanup: cleanup,
        });
        if (result.role === 'LLM' && before !== null) this.dependencies.onLlmProfileChanged?.(result.profileId);
        if (before?.state === 'active' && before.role === 'LLM') this.dependencies.onManualLlmChanged?.();
        return result;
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
      const surfacedError = error instanceof ModelProfileUpdateConflict ? new ModelProfileGenerationConflict(error.profileId) : error;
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
          throw new AggregateError([surfacedError, cleanupError], 'profile save failed; new credential cleanup is pending');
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
  async smokeModelProfile(input: { role: ModelRole; profileId: string; expectedGeneration?: number | undefined }): Promise<ModelProfileView> {
    return this.smokeProfile(input, false);
  }

  previewModelPurpose(input: PurposePreviewInput<'PROBLEM_ANALYSIS'>): Promise<PurposePreviewResults['PROBLEM_ANALYSIS']>;
  previewModelPurpose(input: PurposePreviewInput<'CAPABILITY_BUILD'>): Promise<PurposePreviewResults['CAPABILITY_BUILD']>;
  previewModelPurpose(input: PurposePreviewInput<'REVIEW_QUESTION'>): Promise<PurposePreviewResults['REVIEW_QUESTION']>;
  previewModelPurpose(input: PurposePreviewInput<'TASK_QUERY_INTERPRETATION'>): Promise<PurposePreviewResults['TASK_QUERY_INTERPRETATION']>;
  previewModelPurpose(input: PurposePreviewInput): Promise<PurposePreviewResults[keyof PurposePreviewResults]>;
  async previewModelPurpose(input: PurposePreviewInput) {
    const profile = this.requireProfile(input.profileId);
    if (profile.role !== 'LLM' || profile.limits.kind !== 'LLM' || profile.state === 'retired')
      throw new ModelProfileStateInvalid('purpose preview requires a current LLM profile');
    if (profile.generation !== input.expectedGeneration) throw new ModelProfileGenerationConflict(input.profileId);

    const credentialSecret =
      profile.credentialRef === null ? null : await this.dependencies.credentials.read(this.dependencies.credentialServiceFor('LLM'), profile.credentialRef);
    if (profile.credentialRef !== null && credentialSecret === null) throw new ModelCredentialMissing();
    const current = () => {
      const latest = this.requireProfile(input.profileId);
      if (latest.generation !== input.expectedGeneration || latest.state === 'retired') throw new ModelProfileGenerationConflict(input.profileId);
    };
    current();
    const adapterInput = {
      adapterKind: profile.adapterKind,
      structuredOutput: profile.limits.structuredOutput,
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      credentialSecret,
      destination: profile.destination,
      inputBudgetTokens: profile.limits.inputBudgetTokens,
      outputBudgetTokens: profile.limits.outputBudgetTokens,
    };
    const callOptions = {
      signal: new AbortController().signal,
      deadlineMs: Date.now() + profile.limits.timeoutMs,
      attempt: { beforeSend: current, settle: () => undefined },
    };
    if (input.purpose === 'REVIEW_QUESTION') {
      const adapter = this.dependencies.cognitionAdapterFactory(adapterInput);
      if (adapter.question === undefined) throw new ModelProfileStateInvalid('review question adapter is unavailable');
      const target = { kind: 'EPISODE' as const, problemId: randomUUID(), episodeId: randomUUID(), executionId: randomUUID() };
      const result = await adapter.question(
        {
          requestId: randomUUID(),
          target,
          intent: reviewQuestionIntent(target, ['synthetic-review-span']),
          spans: [{ evidenceSpanId: 'synthetic-review-span', role: 'USER', quote: 'The synthetic task result is still unknown.' }],
        },
        { ...callOptions, attemptLimit: 1, repairLimit: 0 },
      );
      current();
      return result;
    }
    if (input.purpose === 'TASK_QUERY_INTERPRETATION') {
      const factory = this.dependencies.taskQueryAdapterFactory;
      if (factory === undefined) throw new ModelProfileStateInvalid('task query adapter is unavailable');
      const query = buildTaskQuery('Compare synthetic nebula-7 before 2026-09-17. Do not include cancelled orders.');
      const result = await factory(adapterInput).interpret({ promptVersion: TASK_QUERY_PROMPT_VERSION, fragments: query.spans }, callOptions);
      applyTaskQueryInterpretation(query, result);
      current();
      return result;
    }
    if (input.purpose === 'CAPABILITY_BUILD') {
      const factory = this.dependencies.capabilityBuildAdapterFactory;
      if (factory === undefined) throw new ModelProfileStateInvalid('capability build adapter is unavailable');
      const result = await factory(adapterInput).build(buildCapabilityBuildSmokeRequest(), callOptions);
      current();
      return result.kind === 'BUILT'
        ? {
            kind: result.kind,
            title: result.specification.title,
            changeExplanation: result.specification.changeExplanation,
            nodeCount: result.specification.workflow.length,
            programCount: result.specification.programs.length,
          }
        : result;
    }
    const factory = this.dependencies.problemAnalysisAdapterFactory;
    if (factory === undefined) throw new ModelProfileStateInvalid('problem analysis adapter is unavailable');
    const result = await factory(adapterInput).analyze(
      buildProblemAnalysisRequest({
        question: 'Why did the synthetic total change?',
        context: '',
        observationAllowed: false,
        evidence: [{ alias: 'e0', role: 'USER', quote: 'Synthetic total was 10 on day 1 and 12 on day 2. No causal observation is available.' }],
      }),
      callOptions,
    );
    current();
    return result;
  }

  async reverifyApprovedModelProfile(input: { profileId: string; expectedGeneration: number }): Promise<ModelProfileView> {
    return this.smokeProfile({ role: 'LLM', ...input }, true);
  }

  private async smokeProfile(
    input: { role: ModelRole; profileId: string; expectedGeneration?: number | undefined },
    approvedRetired: boolean,
  ): Promise<ModelProfileView> {
    const profile = this.requireProfile(input.profileId);
    if (profile.role !== input.role) {
      throw new ModelProfileStateInvalid('the command role does not own this profile');
    }
    if (approvedRetired) {
      if (
        profile.state !== 'retired' ||
        profile.role !== 'LLM' ||
        !this.dependencies.approvedRetiredModelProfile?.(profile.profileId, profile.generation, profile.credentialFingerprint)
      )
        throw new ModelProfileStateInvalid('only the exact suspended approved LLM can be reverified');
      if (this.modelRoleProfiles('LLM').backups.length >= 2)
        throw new ModelProfileStateInvalid('remove an unused backup before reverifying the approved model');
    } else if (profile.state !== 'candidate' && profile.state !== 'verified')
      throw new ModelProfileStateInvalid('only a candidate or verified profile can be smoked');
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== profile.generation) {
      throw new ModelProfileGenerationConflict(input.profileId);
    }
    let credentialSecret: string | null = null;
    if (profile.credentialRef !== null) {
      credentialSecret = await this.dependencies.credentials.read(this.dependencies.credentialServiceFor(profile.role), profile.credentialRef);
      if (credentialSecret === null) {
        throw new ModelCredentialMissing();
      }
      if (approvedRetired && fingerprintOf(credentialSecret) !== profile.credentialFingerprint) throw new ModelCredentialMissing();
    }
    const callOptions = {
      deadlineMs: Date.now() + profile.limits.timeoutMs,
      signal: new AbortController().signal,
    };
    if (profile.limits.kind === 'LLM') {
      const adapter = this.dependencies.cognitionAdapterFactory({
        adapterKind: profile.adapterKind,
        structuredOutput: profile.limits.structuredOutput,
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
      const order = await this.dependencies
        .rerankerAdapterFactory({
          endpointUrl: profile.endpointUrl,
          modelId: profile.modelId,
          credentialSecret,
          destination: profile.destination,
        })
        .rerank(
          {
            query: 'sapilume synthetic reranker smoke v1',
            candidates: [
              { alias: aliases[0]!, text: 'synthetic relevant candidate' },
              { alias: aliases[1]!, text: 'synthetic less relevant candidate' },
            ],
          },
          callOptions,
        );
      if (order.length !== 2) {
        throw new ModelProfileStateInvalid('reranker smoke did not return the exact candidate set');
      }
    }
    const verified = this.dependencies.transact(() => {
      if (
        approvedRetired &&
        (!this.dependencies.approvedRetiredModelProfile?.(profile.profileId, profile.generation, profile.credentialFingerprint) ||
          this.modelRoleProfiles('LLM').backups.length >= 2)
      )
        throw new ModelProfileStateInvalid('the approved retired profile changed during its synthetic smoke');
      const receipt = {
        profileId: profile.profileId,
        expectedGeneration: profile.generation,
        smokedAtMs: Date.now(),
        capabilityFingerprint: capabilityFingerprintOf(profile),
      };
      return approvedRetired
        ? this.dependencies.userControl.reverifyApprovedModelProfile(receipt)
        : this.dependencies.userControl.markCognitionModelProfileVerified(receipt);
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
  async activateModelProfile(input: { role: ModelRole; profileId: string; expectedGeneration: number }): Promise<ModelProfileView> {
    const profile = this.requireProfile(input.profileId);
    if (profile.role !== input.role) {
      throw new ModelProfileStateInvalid('the command role does not own this profile');
    }
    if (input.expectedGeneration !== profile.generation) {
      throw new ModelProfileGenerationConflict(input.profileId);
    }
    if (profile.state === 'active') {
      if (profile.role === 'LLM') {
        const activation = this.dependencies.userControl.llmRoleActivation();
        if (activation.origin === 'EVOLUTION') {
          this.dependencies.transact(() => {
            this.dependencies.userControl.adoptActiveLlmAsManual({
              profileId: profile.profileId,
              expectedGeneration: profile.generation,
              expectedRevision: activation.revision,
            });
            this.dependencies.onManualLlmChanged?.();
          });
        }
      }
      return this.toView(profile);
    }
    if (profile.state !== 'verified') {
      throw new ModelProfileVerificationStale(input.profileId);
    }
    if (profile.limits.kind === 'LLM') {
      const reserves = this.dependencies.distillationReserves();
      if (
        distillationAutoTargetTokens(profile.limits.inputBudgetTokens, reserves.systemReserveTokens, reserves.outputReserveTokens) < MIN_EFFECTIVE_INPUT_TOKENS
      ) {
        throw new ModelContextCapabilityInsufficient(input.profileId);
      }
    }
    const activated = this.dependencies.transact(() => {
      const current = this.dependencies.userControl.activateCognitionModelProfile({
        profileId: profile.profileId,
        expectedGeneration: profile.generation,
      });
      if (current.role === 'LLM') {
        this.dependencies.onManualLlmChanged?.();
        this.dependencies.onEvidenceAnswerAvailabilityChanged();
      }
      return current;
    });
    return this.toView(activated);
  }

  async removeBackup(input: { role: ModelRole; profileId: string; expectedGeneration: number }): Promise<void> {
    const profile = this.requireProfile(input.profileId);
    if (profile.role !== input.role || (profile.state !== 'candidate' && profile.state !== 'verified')) {
      throw new ModelProfileStateInvalid('only an unactivated backup can be removed');
    }
    if (profile.generation !== input.expectedGeneration) throw new ModelProfileGenerationConflict(input.profileId);
    const cleanup =
      profile.credentialRef === null
        ? null
        : {
            cleanupId: randomUUID(),
            service: this.dependencies.credentialServiceFor(profile.role),
            account: profile.credentialRef,
            ownerId: profile.profileId,
            createdAtMs: Date.now(),
          };
    this.dependencies.transact(() => {
      this.dependencies.userControl.retireCognitionModelProfileBackup({
        profileId: profile.profileId,
        expectedGeneration: profile.generation,
        credentialCleanup: cleanup,
      });
      if (profile.role === 'LLM') this.dependencies.onLlmProfileChanged?.(profile.profileId);
    });
    if (cleanup !== null) {
      try {
        await this.dependencies.credentials.delete(cleanup.service, cleanup.account);
        this.dependencies.userControl.completeCredentialCleanup(cleanup.cleanupId);
      } catch {
        // The committed UC cleanup operation retries this external side effect.
      }
    }
  }

  private requireProfile(profileId: string): CognitionModelProfile {
    const profile = this.dependencies.userControl.listCognitionModelProfiles().find((candidate) => candidate.profileId === profileId) ?? null;
    if (profile === null) {
      throw new ModelProfileUnknown(profileId);
    }
    return profile;
  }

  /** Exact-purpose grant hints, resolved against the real DataLifecycle truth. */
  private remoteProcessingGrants(
    profile: CognitionModelProfile,
    destinationFingerprint: string,
    grants: readonly DataUseGrant[],
  ): ModelProfileView['remoteProcessingGrants'] {
    return modelPurposesForProfileRole(profile.role).filter((modelPurpose) => {
      const scope = exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: profile.role,
        modelPurpose,
        destinationFingerprint,
      });
      return grants.filter((grant) => dataUseGrantCovers('MODEL_PROCESSING', grant.scope, scope)).length === 1;
    });
  }

  private toView(profile: CognitionModelProfile, grants?: readonly DataUseGrant[]): ModelProfileView {
    if (profile.state === 'retired') {
      // Retired profiles are history: the working card never renders them.
      throw new ModelProfileUnknown(profile.profileId);
    }
    const destinationFingerprint = modelDestinationFingerprint(profile.destination);
    const remoteProcessingGrants =
      profile.state === 'active' || profile.state === 'verified'
        ? this.remoteProcessingGrants(
            profile,
            destinationFingerprint,
            grants ?? this.dependencies.dataLifecycle.listCurrentGrantedGrants('MODEL_PROCESSING', this.dependencies.userControl.getState().userId),
          )
        : null;
    return {
      profileId: profile.profileId,
      role: profile.role,
      adapterKind: profile.adapterKind,
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      destination: profile.destination,
      destinationFingerprint,
      credentialSet: profile.credentialRef !== null,
      credentialFingerprint: profile.credentialFingerprint,
      limits: profile.limits,
      capabilityFingerprint: profile.capabilityFingerprint,
      state: profile.state,
      generation: profile.generation,
      verifiedAtMs: profile.state === 'verified' || profile.state === 'active' ? profile.updatedAtMs : null,
      remoteProcessingGrants,
      createdAtMs: profile.createdAtMs,
      updatedAtMs: profile.updatedAtMs,
    };
  }
}
