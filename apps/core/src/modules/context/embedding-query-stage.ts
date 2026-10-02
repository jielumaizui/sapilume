import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type ModelAttemptObserver,
} from '../cognition/cognition-model-port.js';
import { type DataEligibilityPort, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { freezeModelInputPermissions, type ModelInputPermission, modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import type { CognitionModelProfile } from '../user-control/user-control-contract.js';
import { type EmbeddingAdapterFactory, VectorGenerationStale, VectorGenerationUnavailable, type VectorQueryAdmission } from './cognition-vector-generation.js';
import type { LiveRetrievalVectorState } from './context-contract.js';
import { contextModelPermissionFence } from './context-model-permission-fence.js';
import { EMBEDDING_QUERY_MODEL_PURPOSE } from './embedding-model-port.js';

export interface PreparedEmbeddingQuery {
  readonly vector: Float32Array;
  readonly admission: VectorQueryAdmission;
  readonly queryPurpose: 'EMBEDDING_QUERY' | 'EVOLUTION_EVALUATION';
  readonly queryPermissionId: string;
  readonly queryPermissionGeneration: number;
  readonly inputPermissions?: readonly ModelInputPermission[];
}

export type EmbeddingQueryPreparation =
  | { readonly state: 'USED'; readonly prepared: PreparedEmbeddingQuery }
  | { readonly state: Exclude<LiveRetrievalVectorState, 'USED'>; readonly prepared: null };

export interface VectorQueryAdmissionPort {
  queryAdmission(): VectorQueryAdmission;
}

/** Context-owned optional remote query stage. It has no eligibility or score
 * authority: it proves the exact QUERY grant, emits one bounded query, then
 * proves the same profile/grant/vector cut again before returning the vector. */
export class EmbeddingQueryStage {
  constructor(
    private readonly dependencies: {
      readonly vectors: VectorQueryAdmissionPort;
      readonly dataLifecycle: DataEligibilityPort;
      readonly profiles: () => readonly CognitionModelProfile[];
      readonly userId: () => string;
      readonly credentials: SecureCredentialStore;
      readonly credentialService: string;
      readonly adapterFactory: EmbeddingAdapterFactory;
      readonly sourceAllowed?: (sourceId: string) => boolean;
    },
  ) {}

  async prepare(input: {
    readonly queryText: string;
    readonly sourceIds?: readonly string[];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly purpose?: 'EVOLUTION_EVALUATION';
    readonly attempt?: ModelAttemptObserver;
  }): Promise<EmbeddingQueryPreparation> {
    if (input.purpose === 'EVOLUTION_EVALUATION' && input.attempt === undefined) throw new Error('EVOLUTION_ATTEMPT_REQUIRED');
    if (input.queryText.trim().length === 0) {
      return { state: 'DISABLED_EMPTY_QUERY', prepared: null };
    }
    let admission: VectorQueryAdmission;
    try {
      admission = this.dependencies.vectors.queryAdmission();
    } catch (error) {
      if (error instanceof VectorGenerationUnavailable || error instanceof VectorGenerationStale) {
        return { state: 'DISABLED_INDEX', prepared: null };
      }
      throw error;
    }
    const profile = this.profile(admission);
    if (profile === null) return { state: 'DISABLED_STALE', prepared: null };
    const purpose = input.purpose ?? EMBEDDING_QUERY_MODEL_PURPOSE;
    const access = this.access(profile, purpose, input.sourceIds ?? []);
    if (access === null) return { state: 'DISABLED_PERMISSION', prepared: null };
    let secret: string | null;
    try {
      secret =
        access.profile.credentialRef === null
          ? null
          : await this.dependencies.credentials.read(this.dependencies.credentialService, access.profile.credentialRef);
    } catch {
      return { state: 'DISABLED_FAILURE', prepared: null };
    }
    if (access.profile.credentialRef !== null && secret === null) {
      return { state: 'DISABLED_STALE', prepared: null };
    }
    if (!this.sameAccess(admission, access.inputPermissions)) {
      return { state: 'DISABLED_STALE', prepared: null };
    }
    try {
      input.attempt?.bindProfile?.({
        role: 'EMBEDDING',
        profileId: access.profile.profileId,
        profileGeneration: access.profile.generation,
        destinationFingerprint: modelDestinationFingerprint(access.profile.destination),
        permissionId: access.permissionId,
        permissionGeneration: access.permissionGeneration,
        inputPermissions: access.inputPermissions,
      });
      const vector = await this.dependencies
        .adapterFactory({
          endpointUrl: access.profile.endpointUrl,
          modelId: access.profile.modelId,
          credentialSecret: secret,
          destination: access.profile.destination,
          dimension: admission.dimension,
        })
        .embed(input.queryText, {
          signal: input.signal,
          deadlineMs: Math.min(input.deadlineMs, Date.now() + access.profile.limits.timeoutMs),
          attempt: contextModelPermissionFence(input.attempt, () => this.sameAccess(admission, access.inputPermissions)),
        });
      if (!this.sameAccess(admission, access.inputPermissions)) {
        return { state: 'DISABLED_STALE', prepared: null };
      }
      return {
        state: 'USED',
        prepared: {
          vector,
          admission,
          queryPurpose: purpose,
          queryPermissionId: access.permissionId,
          queryPermissionGeneration: access.permissionGeneration,
          inputPermissions: access.inputPermissions,
        },
      };
    } catch (error) {
      if (error instanceof CognitionModelCallAborted || error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure)
        return { state: 'DISABLED_FAILURE', prepared: null };
      throw error;
    }
  }

  private profile(admission: VectorQueryAdmission):
    | (CognitionModelProfile & {
        readonly limits: { readonly kind: 'EMBEDDING'; readonly dimension: number; readonly timeoutMs: number };
        readonly capabilityFingerprint: string;
      })
    | null {
    const profile = this.dependencies
      .profiles()
      .find(
        (candidate) =>
          candidate.role === 'EMBEDDING' &&
          candidate.state === 'active' &&
          candidate.limits.kind === 'EMBEDDING' &&
          candidate.capabilityFingerprint !== null &&
          candidate.profileId === admission.profileId &&
          candidate.generation === admission.profileGeneration &&
          candidate.modelId === admission.modelId &&
          candidate.limits.dimension === admission.dimension &&
          candidate.capabilityFingerprint === admission.capabilityFingerprint &&
          modelDestinationFingerprint(candidate.destination) === admission.destinationFingerprint,
      );
    return profile === undefined || profile.limits.kind !== 'EMBEDDING' || profile.capabilityFingerprint === null
      ? null
      : (profile as CognitionModelProfile & {
          limits: { kind: 'EMBEDDING'; dimension: number; timeoutMs: number };
          capabilityFingerprint: string;
        });
  }

  private access(
    profile: CognitionModelProfile & {
      readonly limits: { readonly kind: 'EMBEDDING'; readonly dimension: number; readonly timeoutMs: number };
      readonly capabilityFingerprint: string;
    },
    purpose: 'EMBEDDING_QUERY' | 'EVOLUTION_EVALUATION',
    sourceIds: readonly string[],
  ): {
    readonly profile: CognitionModelProfile & {
      readonly limits: { readonly kind: 'EMBEDDING'; readonly dimension: number; readonly timeoutMs: number };
      readonly capabilityFingerprint: string;
    };
    readonly permissionId: string;
    readonly permissionGeneration: number;
    readonly inputPermissions: readonly ModelInputPermission[];
  } | null {
    const permissions = freezeModelInputPermissions(
      this.dependencies.dataLifecycle,
      this.dependencies.userId(),
      exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: purpose,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      }),
      sourceIds,
    );
    if (permissions === null || !sourceIds.every((id) => this.dependencies.sourceAllowed?.(id) !== false)) return null;
    return { profile, permissionId: permissions[0]!.permissionId, permissionGeneration: permissions[0]!.permissionGeneration, inputPermissions: permissions };
  }

  private sameAccess(admission: VectorQueryAdmission, permissions: readonly ModelInputPermission[]): boolean {
    try {
      const current = this.dependencies.vectors.queryAdmission();
      return (
        sameVectorAdmission(current, admission) &&
        this.profile(current) !== null &&
        modelInputPermissionsCurrent(this.dependencies.dataLifecycle, this.dependencies.userId(), permissions) &&
        permissions.every((ref) => ref.permissionScope.source.mode === 'ANY' || this.dependencies.sourceAllowed?.(ref.permissionScope.source.value) !== false)
      );
    } catch (error) {
      if (error instanceof VectorGenerationUnavailable || error instanceof VectorGenerationStale) return false;
      throw error;
    }
  }
}

function sameVectorAdmission(left: VectorQueryAdmission, right: VectorQueryAdmission): boolean {
  return (
    left.generationId === right.generationId &&
    left.profileId === right.profileId &&
    left.profileGeneration === right.profileGeneration &&
    left.destinationFingerprint === right.destinationFingerprint &&
    left.capabilityFingerprint === right.capabilityFingerprint &&
    left.modelId === right.modelId &&
    left.dimension === right.dimension &&
    left.indexPermissionId === right.indexPermissionId &&
    left.indexPermissionGeneration === right.indexPermissionGeneration &&
    left.deletionGeneration === right.deletionGeneration &&
    left.cognitionWatermark === right.cognitionWatermark &&
    left.currentHeadDigest === right.currentHeadDigest
  );
}
