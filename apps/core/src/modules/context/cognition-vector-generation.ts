import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type { DeletionRetryPolicy, DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CognitionLexicalProjectionPort } from '../cognition/cognition-contract.js';
import type { CognitionHeadIdentity } from '../cognition/cognition-persistence-contract.js';
import type { CognitionModelProfile } from '../user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import {
  CognitionVectorStoreCorrupt,
  type SqliteCognitionVectorStore,
  type VectorGenerationRecord,
  type VectorItemClaim,
} from '../../adapters/sqlite/cognition-vector-store.js';
import type { EmbeddingModelPort } from './embedding-model-port.js';
import { EMBEDDING_INDEX_MODEL_PURPOSE } from './embedding-model-port.js';

export interface CognitionVectorSource extends CognitionLexicalProjectionPort {
  cognitionHeadIdentity(): CognitionHeadIdentity;
}

export interface EmbeddingAdapterFactory {
  (input: {
    endpointUrl: string;
    modelId: string;
    credentialSecret: string | null;
    destination: CognitionModelProfile['destination'];
    dimension: number;
  }): EmbeddingModelPort;
}

export interface VectorEligibilitySnapshot {
  readonly revisionIds: readonly string[];
  readonly cognitionWatermark: number;
  readonly currentHeadDigest: string;
  readonly deletionGeneration: number;
}

export interface CognitionVectorCandidate {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly score: number;
}

interface VectorGenerationStatusView {
  readonly generationId: string;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly dimension: number;
  readonly expectedItemCount: number;
  readonly status: VectorGenerationRecord['status'];
  readonly lastErrorCode: string | null;
  readonly createdAtMs: number;
  readonly activatedAtMs: number | null;
}

export class VectorGenerationUnavailable extends Error {
  readonly code = 'VECTOR_GENERATION_UNAVAILABLE';
}

export class VectorGenerationStale extends Error {
  readonly code = 'VECTOR_GENERATION_STALE';
}

export class VectorRebuildInProgress extends Error {
  readonly code = 'VECTOR_REBUILD_IN_PROGRESS';
}

const PERMANENT_FAILURES = new Set([
  'MODEL_ENDPOINT_INVALID',
  'MODEL_DESTINATION_DRIFT',
  'MODEL_ENDPOINT_REDIRECT',
  'MODEL_HTTP_PERMANENT',
  'MODEL_OUTPUT_INVALID',
  'MODEL_IDENTITY_DRIFT',
  'MODEL_RESPONSE_TOO_LARGE',
  'VECTOR_GENERATION_STALE',
]);

function workId(generationId: string, revisionId: string): string {
  return JSON.stringify([generationId, revisionId]);
}

function parseWorkId(value: string): readonly [string, string] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CognitionVectorStoreCorrupt();
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    parsed.some((part) => typeof part !== 'string' || part.length === 0)
  ) throw new CognitionVectorStoreCorrupt();
  return [parsed[0] as string, parsed[1] as string];
}

/**
 * Context-owned rebuildable vector generation. It freezes profile/grant,
 * DataLifecycle and Cognition head facts, sends only one frozen statement per
 * claim, and atomically activates a fully validated candidate generation.
 */
export class CognitionVectorGeneration implements OwnerWorkParticipant {
  readonly participantId = 'cognition-vector-generation';
  readonly lane = 'MODEL' as const;

  constructor(private readonly dependencies: {
    readonly store: SqliteCognitionVectorStore;
    readonly source: CognitionVectorSource;
    readonly dataLifecycle: DataLifecycle;
    readonly profiles: () => readonly CognitionModelProfile[];
    readonly userId: () => string;
    readonly credentials: SecureCredentialStore;
    readonly credentialService: string;
    readonly adapterFactory: EmbeddingAdapterFactory;
    readonly retryPolicy: DeletionRetryPolicy;
    readonly claimLeaseMs: number;
    readonly onTerminalFailure?: ((failure: {
      readonly generationId: string;
      readonly revisionId: string;
      readonly errorCode: string;
      readonly attempts: number;
    }) => void) | undefined;
  }) {}

  requestRebuild(nowMs: number = Date.now()): VectorGenerationRecord {
    if (this.dependencies.store.buildingGeneration() !== null) throw new VectorRebuildInProgress();
    const profile = this.activeEmbeddingProfile();
    const permission = this.indexPermission(profile);
    const before = this.dependencies.source.cognitionHeadIdentity();
    const items = [...this.dependencies.source.listCurrentRevisionRefs()]
      .sort((left, right) => left.revisionId.localeCompare(right.revisionId));
    const after = this.dependencies.source.cognitionHeadIdentity();
    if (
      before.watermark !== after.watermark ||
      before.currentHeadDigest !== after.currentHeadDigest ||
      before.activeHeadCount !== after.activeHeadCount ||
      items.length !== after.activeHeadCount
    ) throw new VectorGenerationStale('Cognition heads moved during rebuild admission');
    const deletionGeneration = this.dependencies.dataLifecycle.ownerGenerations().deletionGeneration;
    const generation = this.dependencies.store.startGeneration({
      profileId: profile.profileId,
      profileGeneration: profile.generation,
      destinationFingerprint: modelDestinationFingerprint(profile.destination),
      capabilityFingerprint: profile.capabilityFingerprint!,
      modelId: profile.modelId,
      dimension: profile.limits.kind === 'EMBEDDING' ? profile.limits.dimension : 0,
      normalization: 'L2',
      permissionId: permission.permissionId,
      permissionGeneration: permission.generation,
      deletionGeneration,
      cognitionWatermark: after.watermark,
      currentHeadDigest: after.currentHeadDigest,
      expectedItemCount: items.length,
      items,
      createdAtMs: nowMs,
    });
    if (items.length === 0) {
      this.assertGenerationCurrent(generation);
      return this.dependencies.store.activateGeneration(generation.generationId, nowMs);
    }
    return generation;
  }

  status(): {
    readonly active: VectorGenerationStatusView | null;
    readonly building: VectorGenerationStatusView | null;
    readonly failed: VectorGenerationStatusView | null;
    readonly readiness: 'UNAVAILABLE' | 'BUILDING' | 'CURRENT' | 'STALE';
  } {
    const activeRecord = this.dependencies.store.activeGeneration();
    const buildingRecord = this.dependencies.store.buildingGeneration();
    const failedRecord = this.dependencies.store.latestFailedGeneration();
    const active = activeRecord === null ? null : this.statusView(activeRecord);
    const building = buildingRecord === null ? null : this.statusView(buildingRecord);
    const failed = failedRecord === null ? null : this.statusView(failedRecord);
    if (buildingRecord !== null) return { active, building, failed, readiness: 'BUILDING' };
    if (activeRecord === null) return { active, building, failed, readiness: 'UNAVAILABLE' };
    try {
      this.assertGenerationCurrent(activeRecord);
      return { active, building, failed, readiness: 'CURRENT' };
    } catch (error) {
      if (!(error instanceof VectorGenerationUnavailable || error instanceof VectorGenerationStale)) {
        throw error;
      }
      return { active, building, failed, readiness: 'STALE' };
    }
  }

  query(input: {
    readonly eligibility: VectorEligibilitySnapshot;
    readonly queryVector: Float32Array;
    readonly limit: number;
  }): readonly CognitionVectorCandidate[] {
    const generation = this.dependencies.store.activeGeneration();
    if (generation === null) throw new VectorGenerationUnavailable();
    this.assertGenerationCurrent(generation);
    let queryMagnitudeSquared = 0;
    for (const value of input.queryVector) queryMagnitudeSquared += value * value;
    if (
      input.eligibility.cognitionWatermark !== generation.cognitionWatermark ||
      input.eligibility.currentHeadDigest !== generation.currentHeadDigest ||
      input.eligibility.deletionGeneration !== generation.deletionGeneration ||
      input.queryVector.length !== generation.dimension ||
      !Number.isFinite(queryMagnitudeSquared) || queryMagnitudeSquared <= 0 ||
      !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000 ||
      input.eligibility.revisionIds.length > 100_000 ||
      input.eligibility.revisionIds.some((revisionId) => revisionId.length === 0) ||
      new Set(input.eligibility.revisionIds).size !== input.eligibility.revisionIds.length
    ) throw new VectorGenerationStale('query eligibility does not equal the frozen owner cut');
    return this.dependencies.store.query({
      generationId: generation.generationId,
      eligibleRevisionIds: input.eligibility.revisionIds,
      queryVector: input.queryVector,
      limit: input.limit,
    });
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.store.claimDue(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claim) => this.ownerClaim(claim));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    const held = this.heldClaim(claim);
    return this.dependencies.store.renewClaim(held, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const held = this.heldClaim(claim);
    const generation = this.requireGeneration(held.generationId);
    this.assertGenerationCurrent(generation);
    const projection = this.dependencies.source.readLexicalProjection(held.revisionId);
    if (projection === null || projection.cognitionId !== held.cognitionId) {
      throw new VectorGenerationStale('the frozen cognition revision is no longer eligible');
    }
    const profile = this.activeEmbeddingProfile(generation);
    const credentialSecret = profile.credentialRef === null
      ? null
      : await this.dependencies.credentials.read(
          this.dependencies.credentialService,
          profile.credentialRef,
        );
    if (profile.credentialRef !== null && credentialSecret === null) {
      throw new VectorGenerationStale('the frozen embedding credential is unavailable');
    }
    this.assertGenerationCurrent(generation);
    const confirmed = this.dependencies.source.readLexicalProjection(held.revisionId);
    if (confirmed === null || confirmed.statement !== projection.statement) {
      throw new VectorGenerationStale('the embedding document changed before send');
    }
    const adapter = this.dependencies.adapterFactory({
      endpointUrl: profile.endpointUrl,
      modelId: profile.modelId,
      credentialSecret,
      destination: profile.destination,
      dimension: generation.dimension,
    });
    const vector = await adapter.embed(projection.statement, {
      signal,
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + profile.limits.timeoutMs),
    });
    this.assertGenerationCurrent(generation);
    const after = this.dependencies.source.readLexicalProjection(held.revisionId);
    if (after === null || after.statement !== projection.statement) {
      throw new VectorGenerationStale('the embedding document changed before commit');
    }
    const activate = this.dependencies.store.completedItemCount(generation.generationId)
      === generation.expectedItemCount - 1;
    this.dependencies.store.completeClaim(held, vector, Date.now(), activate);
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const held = this.heldClaim(claim);
    const attempts = held.attemptCount + 1;
    if (PERMANENT_FAILURES.has(failure.errorCode) || attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.store.failGeneration(held, held.generationId, failure.errorCode, Date.now());
      this.dependencies.onTerminalFailure?.({
        generationId: held.generationId,
        revisionId: held.revisionId,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.store.failClaimRetry(
      held,
      failure.errorCode,
      Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
    );
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.store.recoverExpiredClaims(nowMs);
  }

  private activeEmbeddingProfile(generation?: VectorGenerationRecord): CognitionModelProfile & {
    limits: { kind: 'EMBEDDING'; dimension: number; timeoutMs: number };
    capabilityFingerprint: string;
  } {
    const profile = this.dependencies.profiles().find((candidate) =>
      candidate.role === 'EMBEDDING' &&
      candidate.state === 'active' &&
      candidate.limits.kind === 'EMBEDDING' &&
      candidate.capabilityFingerprint !== null &&
      (generation === undefined || (
        candidate.profileId === generation.profileId &&
        candidate.generation === generation.profileGeneration &&
        candidate.modelId === generation.modelId &&
        candidate.limits.dimension === generation.dimension &&
        candidate.capabilityFingerprint === generation.capabilityFingerprint &&
        modelDestinationFingerprint(candidate.destination) === generation.destinationFingerprint
      )),
    );
    if (profile === undefined || profile.limits.kind !== 'EMBEDDING' || profile.capabilityFingerprint === null) {
      throw new VectorGenerationUnavailable('an exact active Embedding profile is required');
    }
    return profile as CognitionModelProfile & {
      limits: { kind: 'EMBEDDING'; dimension: number; timeoutMs: number };
      capabilityFingerprint: string;
    };
  }

  private indexPermission(profile: CognitionModelProfile) {
    const eligibility = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'MODEL_PROCESSING',
      userId: this.dependencies.userId(),
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: profile.profileId,
        profileGeneration: profile.generation,
        modelRole: 'EMBEDDING',
        modelPurpose: EMBEDDING_INDEX_MODEL_PURPOSE,
        destinationFingerprint: modelDestinationFingerprint(profile.destination),
      }),
    });
    const grant = [...eligibility.matchedGrants]
      .sort((left, right) => left.permissionId.localeCompare(right.permissionId))[0];
    if (!eligibility.eligible || grant === undefined) {
      throw new VectorGenerationUnavailable('an exact remote Embedding Index grant is required');
    }
    return { permissionId: grant.permissionId, generation: eligibility.generation };
  }

  private assertGenerationCurrent(generation: VectorGenerationRecord): void {
    const profile = this.activeEmbeddingProfile(generation);
    const permission = this.indexPermission(profile);
    const heads = this.dependencies.source.cognitionHeadIdentity();
    const deletion = this.dependencies.dataLifecycle.ownerGenerations().deletionGeneration;
    if (
      permission.permissionId !== generation.permissionId ||
      permission.generation !== generation.permissionGeneration ||
      deletion !== generation.deletionGeneration ||
      heads.watermark !== generation.cognitionWatermark ||
      heads.currentHeadDigest !== generation.currentHeadDigest ||
      heads.activeHeadCount !== generation.expectedItemCount
    ) throw new VectorGenerationStale('the vector generation owner cut drifted');
  }

  private ownerClaim(claim: VectorItemClaim): OwnerWorkClaim {
    return {
      ownerId: this.participantId,
      workId: workId(claim.generationId, claim.revisionId),
      claimToken: claim.claimToken,
      leaseUntilMs: claim.leaseUntilMs,
      deadlineMs: claim.leaseUntilMs,
    };
  }

  private heldClaim(claim: OwnerWorkClaim): VectorItemClaim {
    if (claim.ownerId !== this.participantId) throw new CognitionVectorStoreCorrupt();
    const [generationId, revisionId] = parseWorkId(claim.workId);
    const held = this.dependencies.store.claimedItem(generationId, revisionId);
    if (held === null || held.claimToken !== claim.claimToken) throw new CognitionVectorStoreCorrupt();
    return held;
  }

  private requireGeneration(generationId: string): VectorGenerationRecord {
    const generation = this.dependencies.store.generation(generationId);
    if (generation === null || generation.status !== 'BUILDING') throw new CognitionVectorStoreCorrupt();
    return generation;
  }

  private statusView(generation: VectorGenerationRecord): VectorGenerationStatusView {
    return {
      generationId: generation.generationId,
      profileId: generation.profileId,
      profileGeneration: generation.profileGeneration,
      dimension: generation.dimension,
      expectedItemCount: generation.expectedItemCount,
      status: generation.status,
      lastErrorCode: generation.lastErrorCode,
      createdAtMs: generation.createdAtMs,
      activatedAtMs: generation.activatedAtMs,
    };
  }
}
