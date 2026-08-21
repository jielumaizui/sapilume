import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../cognition/cognition-model-port.js';
import { exactEligibleDataUseGrant, type DataEligibilityPort } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CognitionModelProfile } from '../user-control/user-control-contract.js';
import { type EmbeddingAdapterFactory, type VectorQueryAdmission, VectorGenerationStale, VectorGenerationUnavailable } from './cognition-vector-generation.js';
import { EMBEDDING_QUERY_MODEL_PURPOSE } from './embedding-model-port.js';
import type { LiveRetrievalVectorState } from './context-contract.js';

export interface PreparedEmbeddingQuery {
  readonly vector: Float32Array;
  readonly admission: VectorQueryAdmission;
  readonly queryPermissionId: string;
  readonly queryPermissionGeneration: number;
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
    },
  ) {}

  async prepare(input: { readonly queryText: string; readonly deadlineMs: number; readonly signal: AbortSignal }): Promise<EmbeddingQueryPreparation> {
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
    const access = this.access(profile);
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
    if (!this.sameAccess(admission, access.permissionId, access.permissionGeneration)) {
      return { state: 'DISABLED_STALE', prepared: null };
    }
    try {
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
        });
      if (!this.sameAccess(admission, access.permissionId, access.permissionGeneration)) {
        return { state: 'DISABLED_STALE', prepared: null };
      }
      return {
        state: 'USED',
        prepared: {
          vector,
          admission,
          queryPermissionId: access.permissionId,
          queryPermissionGeneration: access.permissionGeneration,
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
  ): {
    readonly profile: CognitionModelProfile & {
      readonly limits: { readonly kind: 'EMBEDDING'; readonly dimension: number; readonly timeoutMs: number };
      readonly capabilityFingerprint: string;
    };
    readonly permissionId: string;
    readonly permissionGeneration: number;
  } | null {
    const eligibility = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      userId: this.dependencies.userId(),
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: EMBEDDING_QUERY_MODEL_PURPOSE,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      }),
    });
    const grant = exactEligibleDataUseGrant(eligibility);
    if (grant === null) return null;
    return {
      profile,
      permissionId: grant.permissionId,
      permissionGeneration: grant.generation,
    };
  }

  private sameAccess(admission: VectorQueryAdmission, permissionId: string, permissionGeneration: number): boolean {
    try {
      const current = this.dependencies.vectors.queryAdmission();
      const profile = this.profile(current);
      const access = profile === null ? null : this.access(profile);
      return sameVectorAdmission(current, admission) && access?.permissionId === permissionId && access.permissionGeneration === permissionGeneration;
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
