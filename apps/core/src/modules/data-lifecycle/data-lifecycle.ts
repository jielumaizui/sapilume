import { randomUUID } from 'node:crypto';
import {
  DATA_USE_KINDS,
  DataUseScopeSchema,
  GrantDataUseCommandSchema,
  dataUseScopeTargetKey,
  parseLegacySourceTargetKey,
  parseSourceTargetKey,
  sourceDeletionBarrierKey,
  type DataUseGrant,
  type DataUseKind,
  type DataUseScope,
  type GrantDataUseCommand,
  type LegacySourceIdentity,
  type ParsedGrantDataUseCommand,
} from './data-lifecycle-contract.js';
import type { ConversationIdentity } from '../connector-turn/connector-turn-contract.js';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';

export type { DataUseGrant, DataUseKind, DataUseScope } from './data-lifecycle-contract.js';

/**
 * The generalized LifecycleOperation (F1-03). The algebra is fixed: new
 * DELETE_SOURCE requests use SOURCE_ID + canonical source_id and own a
 * DeletionGeneration/Tombstone; REVOKE_USE uses DATA_USE_SCOPE + a
 * normalized grant scope key and only advances the permission generation
 * without ever creating a tombstone; FORGET/CORRECT/CHANGE_SCOPE are
 * Cognition commands and never create a LifecycleOperation. Pre-0021
 * TURN_SCOPED/LEGACY_UNSCOPED rows keep their composite target keys.
 */
export interface DeleteSourceBySourceIdOperation {
  readonly operationKind: 'DELETE_SOURCE';
  readonly targetIdentityKind: 'SOURCE_ID';
  readonly operationId: string;
  /** The canonical source_id. */
  readonly targetKey: string;
  readonly sourceId: string;
  /** Denormalized propagation identity; it survives the physical erasure. */
  readonly conversation: ConversationIdentity | null;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

export interface DeleteSourceTurnScopedOperation {
  readonly operationKind: 'DELETE_SOURCE';
  readonly targetIdentityKind: 'TURN_SCOPED';
  readonly operationId: string;
  /** The preserved six-part composite target key. */
  readonly targetKey: string;
  readonly conversation: ConversationIdentity;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

export interface DeleteSourceLegacyOperation {
  readonly operationKind: 'DELETE_SOURCE';
  readonly targetIdentityKind: 'LEGACY_UNSCOPED';
  readonly operationId: string;
  readonly targetKey: string;
  readonly legacy: LegacySourceIdentity;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

export interface RevokeUseOperation {
  readonly operationKind: 'REVOKE_USE';
  readonly targetIdentityKind: 'DATA_USE_SCOPE';
  readonly operationId: string;
  /** The normalized grant scope key. */
  readonly targetKey: string;
  readonly useKind: DataUseKind;
  readonly permissionGeneration: number;
}

export type LifecycleOperation =
  | DeleteSourceBySourceIdOperation
  | DeleteSourceTurnScopedOperation
  | DeleteSourceLegacyOperation
  | RevokeUseOperation;

export interface ParticipantResult {
  readonly outcome: 'APPLIED';
}

/**
 * LifecycleParticipant (F1-03 fixed interface): the composition-only
 * propagation seam. It is deliberately synchronous: an owner must perform
 * every write before returning so DataLifecycle can commit that effect and
 * the participant receipt in one SQLite transaction. A Promise here would
 * let an eventual rejection escape after its receipt had been marked done.
 */
export interface LifecycleParticipant {
  readonly participantId: string;
  supports(operation: LifecycleOperation): boolean;
  apply(operation: LifecycleOperation): ParticipantResult;
}

/** The resolution a DELETE_SOURCE request needs from the SourceEvidence owner. */
export interface SourceDeletionTarget {
  readonly sourceId: string;
  readonly sourceGeneration: number;
  /** Present for every F1 source; nullable only for retained legacy repair facts. */
  readonly projectId?: string | null;
  readonly conversation: ConversationIdentity | null;
}

/** Authoritative eligibility versions for disposable browser display caches. */
export interface DisplayCacheVersion {
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
}

/** Content-free browser/Diagnostics view of one DELETE_SOURCE operation. */
export interface SourceDeletionOperationView {
  readonly operationId: string;
  readonly sourceId: string;
  readonly projectId: string | null;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
  readonly status: DeletionOperationStatus;
  readonly completed: boolean;
  readonly failure: {
    readonly participantName: string;
    readonly errorCode: string;
    readonly attempts: number;
  } | null;
}

export interface SourceDeletionResolutionPort {
  findSourceDeletionTarget(sourceId: string): SourceDeletionTarget | null;
  /** Resolves an extant conversation source without reading its content. */
  findSourceDeletionTargetForConversation(
    conversation: ConversationIdentity,
  ): SourceDeletionTarget | null;
}

/** Propagation facts for one conversation-source deletion barrier. */
export interface SourceDeletion extends ConversationIdentity {
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

export interface LegacySourceDeletion extends LegacySourceIdentity {
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

/** DataLifecycle persistence seam; implementations may only mutate dl_* state. */
export interface DataLifecycleRepository {
  /** Runs the callback inside one database transaction. */
  transact<T>(operation: () => T): T;
  getUseGeneration(useKind: DataUseKind): number | null;
  /** Inserts or increments the use-kind epoch; returns the new value. */
  bumpUseGeneration(useKind: DataUseKind): number;
  listGrants(): DataUseGrant[];
  findGrantById(permissionId: string): DataUseGrant | null;
  /** An active grant with exactly this use kind, user and scope tuple. */
  findIdenticalActiveGrant(command: ParsedGrantDataUseCommand): DataUseGrant | null;
  /** Active grants of one use kind owned by one user (match candidates). */
  listActiveGrants(useKind: DataUseKind, userId: string): DataUseGrant[];
  insertGrant(grant: DataUseGrant): void;
  /** CAS on the current state so a concurrent change never goes silent. */
  transitionGrantState(permissionId: string, from: 'active' | 'revoked', to: 'active' | 'revoked', generation: number): boolean;
  displayCacheVersion(): DisplayCacheVersion;
  /** Bumps a conservative, authoritative browser-cache eligibility epoch. */
  bumpDisplayCacheVersion(kind: 'permission' | 'deletion'): number;
  getDeletionGeneration(targetType: string, targetKey: string): number;
  bumpDeletionGeneration(targetType: string, targetKey: string): number;
  insertTombstone(input: {
    targetType: string;
    targetKey: string;
    generation: number;
    sourceGeneration: number;
    /** Durable SOURCE_ID mapping for post-erase restore projection. */
    sourceId: string | null;
  }): void;
  latestTombstone(
    targetType: string,
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null;
  createDeletionOperation(input: {
    operationId: string;
    targetIdentityKind: 'SOURCE_ID' | 'TURN_SCOPED' | 'LEGACY_UNSCOPED';
    targetKey: string;
    sourceId: string | null;
    conversation: ConversationIdentity | null;
    deletionGeneration: number;
    sourceGeneration: number;
    projectId?: string | null;
    participantNames: readonly string[];
  }): void;
  createRevokeUseOperation(input: {
    operationId: string;
    targetKey: string;
    useKind: DataUseKind;
    permissionGeneration: number;
    participantNames: readonly string[];
  }): void;
  claimDueMaintenance(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[];
  /** Restore projection may claim only Tombstone-backed deletion work. */
  claimDueDeleteSourceMaintenance(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[];
  /** Claims the next due participant of one operation (the inline request drive). */
  claimOneForOperation(
    operationId: string,
    nowMs: number,
    leaseMs: number,
  ): MaintenanceClaim | null;
  claimedWorkByToken(
    claimToken: string,
  ): { operation: LifecycleOperation; participantName: string; attempts: number } | null;
  completeClaimedParticipant(claimToken: string): void;
  failClaimedParticipant(
    claimToken: string,
    input: {
      errorCode: string;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void;
  renewClaimedParticipant(claimToken: string, leaseUntilMs: number): boolean;
  recoverExpiredClaims(nowMs: number): number;
  deletionOperationStatus(operationId: string): DeletionOperationStatus;
  sourceDeletionOperationView(operationId: string): SourceDeletionOperationView | null;
  latestSourceDeletionOperationView(
    sourceId: string,
    projectId: string,
  ): SourceDeletionOperationView | null;
  /** Reopens only the failed participant suffix of one still-tombstoned operation. */
  retryFailedSourceDeletionOperation(
    operationId: string,
    expectedDeletionGeneration: number,
    nowMs: number,
  ): boolean;
  failedDeletionOperations(): DeletionTerminalFailure[];
  latestSourceTombstones(): Array<{
    targetKey: string;
    deletionGeneration: number;
    sourceGeneration: number;
    sourceId: string | null;
  }>;
  requeueDeletionOperation(input: {
    operationId: string;
    targetKey: string;
    conversation: ConversationIdentity;
    deletionGeneration: number;
    sourceGeneration: number;
    participantNames: readonly string[];
  }): void;
  /** Restore projection for a SOURCE_ID barrier with or without a conversation identity. */
  requeueSourceIdDeletionOperation(input: {
    operationId: string;
    sourceId: string;
    conversation: ConversationIdentity | null;
    deletionGeneration: number;
    sourceGeneration: number;
    projectId?: string | null;
    participantNames: readonly string[];
  }): void;
  /** Pending operations that carry a Tombstone and must be projected before restore switches. */
  pendingDeleteSourceOperationCount(): number;
  /** Completed receipts are operational history; their authoritative state lives with the owner. */
  purgeCompletedLifecycleOperations(limit: number, completedBeforeMs?: number): number;
  /** Repair-path resolution for a source whose rows were already erased. */
  findLatestSourceIdOperationTarget(sourceId: string): SourceDeletionTarget | null;
  /** Same repair-path mapping for a preserved conversation barrier. */
  findLatestSourceIdOperationTargetForConversation(
    conversation: ConversationIdentity,
  ): SourceDeletionTarget | null;
}

export interface MaintenanceClaim {
  readonly operationId: string;
  readonly participantName: string;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
}

export type DeletionOperationStatus = 'pending' | 'completed' | 'failed';

const LIFECYCLE_TERMINAL_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface DeletionRetryPolicy {
  readonly maxAttempts: number;
  delayMs(attempt: number, workKey: string): number;
}

export interface DeletionTerminalFailure {
  readonly operationId: string;
  readonly targetKey: string;
  readonly participantName: string;
  readonly errorCode: string;
  readonly attempts: number;
}

/** One eligibility check: the use kind plus the complete request scope. */
export interface DataEligibilityRequest {
  readonly useKind: DataUseKind;
  readonly scope: DataUseScope;
}

/**
 * The result of a synchronous scoped eligibility check (v2.2
 * DataEligibilityPort). `generation` is the use-kind permission epoch: a
 * consumer that snapshot an earlier generation can detect a later
 * grant/revoke by comparing values. `profileFingerprint` binds a matched
 * model-processing grant to the exact stored credential fingerprint of the
 * request's provider; it is null for every other use kind.
 */
export interface DataEligibility {
  readonly eligible: boolean;
  readonly generation: number;
  readonly matchedPermissionIds: readonly string[];
  readonly profileFingerprint: string | null;
}

export interface DataEligibilityPort {
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
}

/** Browser/read-model view: one use kind, its epoch and every stored grant. */
export interface DataUseOverview {
  readonly useKind: DataUseKind;
  readonly generation: number;
  readonly grants: readonly DataUseGrant[];
}

/** Resolves a provider id to the irreversible fingerprint of its credential. */
export type ProfileFingerprintPort = (providerId: string) => string | null;

export class DataLifecycleStateCorrupt extends Error {
  readonly code = 'DATA_LIFECYCLE_STATE_CORRUPT';

  constructor() {
    super('The authoritative DataLifecycle state is missing or invalid');
    this.name = 'DataLifecycleStateCorrupt';
  }
}

export class DataUseGrantUnknown extends Error {
  readonly code = 'DATA_USE_GRANT_UNKNOWN';

  constructor(readonly permissionId: string) {
    super(`No DataUseGrant with id ${permissionId}`);
    this.name = 'DataUseGrantUnknown';
  }
}

export class DataUseCommandInvalid extends Error {
  readonly code = 'DATA_USE_COMMAND_INVALID';

  constructor(detail: string) {
    super(`The data use command is invalid: ${detail}`);
    this.name = 'DataUseCommandInvalid';
  }
}

/** No live Source or erased-operation history carries this source_id. */
export class SourceDeletionTargetUnknown extends Error {
  readonly code = 'SOURCE_DELETION_TARGET_UNKNOWN';

  constructor(readonly sourceId: string) {
    super(`No deletable source with id ${sourceId}`);
    this.name = 'SourceDeletionTargetUnknown';
  }
}

/** The browser preview was made against an older Source generation. */
export class SourceDeletionTargetStale extends Error {
  readonly code = 'SOURCE_DELETION_TARGET_STALE';

  constructor(
    readonly sourceId: string,
    readonly expectedSourceGeneration: number,
    readonly actualSourceGeneration: number,
  ) {
    super(`Source ${sourceId} changed from generation ${expectedSourceGeneration} to ${actualSourceGeneration}`);
    this.name = 'SourceDeletionTargetStale';
  }
}

export class SourceDeletionOperationUnknown extends Error {
  readonly code = 'SOURCE_DELETE_OPERATION_UNKNOWN';

  constructor(readonly operationId: string) {
    super(`No source deletion operation with id ${operationId}`);
    this.name = 'SourceDeletionOperationUnknown';
  }
}

export class SourceDeletionRetryUnavailable extends Error {
  readonly code = 'SOURCE_DELETE_RETRY_UNAVAILABLE';

  constructor(readonly operationId: string) {
    super(`Source deletion operation ${operationId} is not retryable`);
    this.name = 'SourceDeletionRetryUnavailable';
  }
}

/** A grant covers a request when every dimension the grant names matches. */
function grantCovers(grant: DataUseGrant, scope: DataUseScope): boolean {
  return (
    grant.userId === scope.userId &&
    (grant.agentRegistrationId === null || grant.agentRegistrationId === scope.agentRegistrationId) &&
    (grant.projectId === null || grant.projectId === scope.projectId) &&
    (grant.sourceId === null || grant.sourceId === scope.sourceId) &&
    (grant.operationId === null || grant.operationId === scope.operationId) &&
    (grant.processingLocation === null || grant.processingLocation === scope.processingLocation) &&
    (grant.providerId === null || grant.providerId === scope.providerId) &&
    (grant.profileGeneration === null || grant.profileGeneration === scope.profileGeneration)
  );
}

/**
 * DataLifecycle (F1-03): scoped DataUse grants with a per-use-kind
 * generation epoch; generalized LifecycleOperation durable work with
 * claim/lease participant receipts. It is the MAINTENANCE lane's first
 * owner-work participant: the runner claims due participant work through it,
 * and every propagation effect and receipt commits in one owner transaction.
 */
export class DataLifecycle
  implements DataEligibilityPort, OwnerWorkParticipant, LifecycleParticipant
{
  readonly participantId = 'data-lifecycle';
  readonly lane = 'MAINTENANCE' as const;

  private participants: LifecycleParticipant[];
  private participantsById: Map<string, LifecycleParticipant>;
  private sourceResolution: SourceDeletionResolutionPort | null = null;
  private deletionRetryPolicy: DeletionRetryPolicy | null = null;
  private claimLeaseMs = 0;
  private onTerminalFailure: ((failure: DeletionTerminalFailure) => void) | null = null;
  private lifecycleAttached = false;

  constructor(
    private readonly repository: DataLifecycleRepository,
    private readonly profileFingerprints: ProfileFingerprintPort | null = null,
  ) {
    // REVOKE_USE is this owner's own lifecycle effect. Keep it available even
    // before composition attaches the delete participant graph so a grant
    // state change can never become an unreceipted side effect.
    this.participants = [this];
    this.participantsById = new Map([[this.participantId, this]]);
  }

  /** Composition-time wiring: participants, the resolution port and bounds. */
  attachLifecycle(input: {
    participants: readonly LifecycleParticipant[];
    sourceResolution: SourceDeletionResolutionPort;
    retryPolicy: DeletionRetryPolicy;
    claimLeaseMs: number;
    onTerminalFailure?: ((failure: DeletionTerminalFailure) => void) | undefined;
  }): void {
    if (this.lifecycleAttached) {
      throw new Error('lifecycle participants are already attached');
    }
    if (
      input.participants.length === 0 ||
      input.participants.some((participant) => participant.participantId === this.participantId) ||
      input.participants.some((participant) => participant.participantId.length === 0) ||
      new Set(input.participants.map((participant) => participant.participantId)).size !==
        input.participants.length
    ) {
      throw new Error('lifecycle participant ids must be non-empty and unique');
    }
    if (!Number.isInteger(input.retryPolicy.maxAttempts) || input.retryPolicy.maxAttempts < 1) {
      throw new Error('deletion retry policy must be bounded');
    }
    if (!Number.isSafeInteger(input.claimLeaseMs) || input.claimLeaseMs < 1) {
      throw new Error('maintenance claim lease must be a positive safe integer');
    }
    this.participants = [this, ...input.participants];
    this.participantsById = new Map(
      this.participants.map((participant) => [participant.participantId, participant]),
    );
    this.sourceResolution = input.sourceResolution;
    this.deletionRetryPolicy = input.retryPolicy;
    this.claimLeaseMs = input.claimLeaseMs;
    this.onTerminalFailure = input.onTerminalFailure ?? null;
    this.lifecycleAttached = true;
  }

  private requireAttached(): {
    sourceResolution: SourceDeletionResolutionPort;
    retryPolicy: DeletionRetryPolicy;
  } {
    if (
      !this.lifecycleAttached ||
      this.sourceResolution === null ||
      this.deletionRetryPolicy === null
    ) {
      throw new Error('lifecycle participants are not attached');
    }
    return { sourceResolution: this.sourceResolution, retryPolicy: this.deletionRetryPolicy };
  }

  /** Every use kind with its current epoch and stored grants. */
  listUseOverviews(): DataUseOverview[] {
    const grants = this.repository.listGrants();
    return DATA_USE_KINDS.map((useKind) => ({
      useKind,
      generation: this.currentUseGeneration(useKind),
      grants: grants.filter((grant) => grant.useKind === useKind),
    }));
  }

  /**
   * Browser caches are disposable only. This version is not an authorization
   * decision; it is the authoritative fail-closed eligibility stamp callers
   * must verify before rendering a persisted projection.
   */
  displayCacheVersion(): DisplayCacheVersion {
    return this.repository.displayCacheVersion();
  }

  /**
   * Creates a scoped grant. Granting is a grant-set change, so the use
   * kind's epoch advances; re-granting an identical active grant is an
   * idempotent read and leaves the epoch untouched.
   */
  grantScopedUse(rawCommand: GrantDataUseCommand): DataUseGrant {
    const parsed = GrantDataUseCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new DataUseCommandInvalid(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    const command = parsed.data;
    return this.repository.transact(() => {
      const identical = this.repository.findIdenticalActiveGrant(command);
      if (identical !== null) {
        return identical;
      }
      const generation = this.repository.bumpUseGeneration(command.useKind);
      const now = Date.now();
      const grant: DataUseGrant = {
        permissionId: randomUUID(),
        useKind: command.useKind,
        userId: command.userId,
        agentRegistrationId: command.agentRegistrationId,
        projectId: command.projectId,
        sourceId: command.sourceId,
        operationId: command.operationId,
        processingLocation: command.processingLocation,
        providerId: command.providerId,
        profileGeneration: command.profileGeneration,
        state: 'active',
        generation,
        retentionPolicy: command.retentionPolicy,
        createdAtMs: now,
        updatedAtMs: now,
      };
      this.repository.insertGrant(grant);
      this.repository.bumpDisplayCacheVersion('permission');
      return grant;
    });
  }

  /**
   * Revokes one grant prospectively: already-claimed work keeps its frozen
   * snapshot, every new check sees the bumped epoch. Revoking an already
   * revoked grant is idempotent and does not advance the epoch.
   */
  revokeGrant(permissionId: string): DataUseGrant {
    const operationId = randomUUID();
    const revoked = this.repository.transact(() => {
      const current = this.repository.findGrantById(permissionId);
      if (current === null) {
        throw new DataUseGrantUnknown(permissionId);
      }
      if (current.state === 'revoked') {
        return current;
      }
      const generation = this.repository.bumpUseGeneration(current.useKind);
      if (!this.repository.transitionGrantState(permissionId, 'active', 'revoked', generation)) {
        throw new DataLifecycleStateCorrupt();
      }
      this.repository.bumpDisplayCacheVersion('permission');
      const updated = this.repository.findGrantById(permissionId);
      if (updated === null || updated.state !== 'revoked' || updated.generation !== generation) {
        throw new DataLifecycleStateCorrupt();
      }
      const operation: RevokeUseOperation = {
        operationKind: 'REVOKE_USE',
        targetIdentityKind: 'DATA_USE_SCOPE',
        operationId,
        targetKey: dataUseScopeTargetKey(updated),
        useKind: updated.useKind,
        permissionGeneration: generation,
      };
      const supporters = this.supportersFor(operation);
      if (supporters.length === 0) {
        throw new DataLifecycleStateCorrupt();
      }
      this.repository.createRevokeUseOperation({
        operationId,
        targetKey: operation.targetKey,
        useKind: updated.useKind,
        permissionGeneration: generation,
        participantNames: supporters.map((participant) => participant.participantId),
      });
      return updated;
    });
    if (this.lifecycleAttached) {
      this.driveOperationInline(operationId, Date.now());
    }
    return revoked;
  }

  /**
   * Default-deny scoped check: eligible only when at least one active grant
   * covers the complete request scope (use kind, user and every named
   * Agent/Project/Source/operation/location/provider/profile generation).
   */
  checkEligibility(rawRequest: DataEligibilityRequest): DataEligibility {
    const scope = DataUseScopeSchema.parse(rawRequest.scope);
    const generation = this.currentUseGeneration(rawRequest.useKind);
    const matched = this.repository
      .listActiveGrants(rawRequest.useKind, scope.userId)
      .filter((grant) => grantCovers(grant, scope));
    return {
      eligible: matched.length > 0,
      generation,
      matchedPermissionIds: matched.map((grant) => grant.permissionId),
      profileFingerprint:
        matched.length > 0 && scope.providerId !== null && this.profileFingerprints !== null
          ? this.profileFingerprints(scope.providerId)
          : null,
    };
  }

  private currentUseGeneration(useKind: DataUseKind): number {
    const generation = this.repository.getUseGeneration(useKind);
    if (generation === null) {
      // Default deny is the seeded baseline; a missing row is corruption, not
      // a hidden default.
      throw new DataLifecycleStateCorrupt();
    }
    return generation;
  }

  /** The current deletion barrier for a target, or null if never deleted. */
  deletionBarrierFor(
    targetType: string,
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null {
    return this.repository.latestTombstone(targetType, targetKey);
  }

  /**
   * Deletes a source by its canonical source_id (the fixed SOURCE_ID
   * algebra): the DeletionGeneration/Tombstone and the LifecycleOperation
   * with its participant receipts commit first (same transaction), then the
   * operation's participants are driven inline. The capture-facing barrier
   * of a conversation source stays its composite sourceTargetKey, so every
   * late event fails closed from this commit on; a participant failure never
   * revokes the barrier.
   */
  requestDeleteSource(sourceId: string, expectedSourceGeneration?: number): {
    operationId: string;
    generation: number;
    sourceGeneration: number;
    status: DeletionOperationStatus;
    completed: boolean;
  } {
    const { sourceResolution } = this.requireAttached();
    const liveTarget = sourceResolution.findSourceDeletionTarget(sourceId);
    const target = liveTarget ?? this.repository.findLatestSourceIdOperationTarget(sourceId);
    if (target === null) {
      throw new SourceDeletionTargetUnknown(sourceId);
    }
    const barrierKey = sourceDeletionBarrierKey(target);
    const priorBarrier = this.repository.latestTombstone('source', barrierKey);
    // A Tombstone is the one durable delete identity for this Source. A
    // normal DELETE can never mint a second generation over an unfinished or
    // terminal failed operation; the explicit retry command below reopens
    // that exact operation and only its failed suffix.
    if (priorBarrier !== null) {
      throw new SourceDeletionTargetStale(
        sourceId,
        expectedSourceGeneration ?? target.sourceGeneration,
        target.sourceGeneration,
      );
    }
    if (
      expectedSourceGeneration !== undefined &&
      (liveTarget === null ||
        target.sourceGeneration !== expectedSourceGeneration)
    ) {
      throw new SourceDeletionTargetStale(
        sourceId,
        expectedSourceGeneration,
        target.sourceGeneration,
      );
    }
    const conversation = target.conversation;
    const sourceGeneration = target.sourceGeneration;
    const operationId = randomUUID();
    const operation: DeleteSourceBySourceIdOperation = {
      operationKind: 'DELETE_SOURCE',
      targetIdentityKind: 'SOURCE_ID',
      operationId,
      targetKey: sourceId,
      sourceId,
      conversation,
      deletionGeneration: 0,
      sourceGeneration,
    };
    const supporters = this.supportersFor(operation);
    if (supporters.length === 0) {
      throw new DataLifecycleStateCorrupt();
    }
    const generation = this.repository.transact(() => {
      const nextGeneration = this.repository.bumpDeletionGeneration('source', barrierKey);
      this.repository.insertTombstone({
        targetType: 'source',
        targetKey: barrierKey,
        generation: nextGeneration,
        sourceGeneration,
        sourceId: target.sourceId,
      });
      this.repository.createDeletionOperation({
        operationId,
        targetIdentityKind: 'SOURCE_ID',
        targetKey: sourceId,
        sourceId,
        conversation,
        deletionGeneration: nextGeneration,
        sourceGeneration,
        projectId: target.projectId ?? conversation?.projectId ?? null,
        participantNames: supporters.map((participant) => participant.participantId),
      });
      this.repository.bumpDisplayCacheVersion('deletion');
      return nextGeneration;
    });
    this.driveOperationInline(operationId, Date.now());
    const status = this.repository.deletionOperationStatus(operationId);
    return {
      operationId,
      generation,
      sourceGeneration,
      status,
      completed: status === 'completed',
    };
  }

  // ---- OwnerWorkParticipant (MAINTENANCE lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    this.requireAttached();
    // The runner poll is the only always-scheduled entry this owner has, so
    // bounded completed-receipt housekeeping rides it; tombstones stay.
    this.repository.purgeCompletedLifecycleOperations(
      100,
      nowMs - LIFECYCLE_TERMINAL_RECEIPT_RETENTION_MS,
    );
    return this.repository
      .claimDueMaintenance(nowMs, limit, this.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: `${claimed.operationId} ${claimed.participantName}`,
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.repository.renewClaimedParticipant(claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    this.executeClaimedSync(claim.claimToken);
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    if (this.repository.claimedWorkByToken(claim.claimToken) === null) {
      // The owner already transitioned the row; never touch another claim.
      return;
    }
    this.failClaimedSync(claim.claimToken, failure.errorCode);
  }

  /** Restart-only recovery: expired participant leases become claimable again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.repository.recoverExpiredClaims(nowMs);
  }

  failedDeletionOperations(): DeletionTerminalFailure[] {
    return this.repository.failedDeletionOperations();
  }

  /** Content-free status read; the HTTP facade still enforces Project ownership. */
  sourceDeletionOperationView(operationId: string): SourceDeletionOperationView | null {
    return this.repository.sourceDeletionOperationView(operationId);
  }

  /** Content-free status lookup used after the Source owner has erased its body. */
  latestSourceDeletionOperationView(
    sourceId: string,
    projectId: string,
  ): SourceDeletionOperationView | null {
    return this.repository.latestSourceDeletionOperationView(sourceId, projectId);
  }

  /**
   * Explicit retry preserves the original Tombstone and operation identity.
   * It reopens only the failed participant suffix, so already-completed
   * owner effects remain immutable and no second delete generation is minted.
   */
  retryFailedSourceDeletion(input: {
    operationId: string;
    projectId: string;
    expectedDeletionGeneration: number;
  }): SourceDeletionOperationView {
    this.requireAttached();
    const current = this.repository.sourceDeletionOperationView(input.operationId);
    if (current === null || current.projectId !== input.projectId) {
      throw new SourceDeletionOperationUnknown(input.operationId);
    }
    if (
      current.status !== 'failed' ||
      current.deletionGeneration !== input.expectedDeletionGeneration ||
      !this.repository.retryFailedSourceDeletionOperation(
        input.operationId,
        input.expectedDeletionGeneration,
        Date.now(),
      )
    ) {
      throw new SourceDeletionRetryUnavailable(input.operationId);
    }
    this.driveOperationInline(input.operationId, Date.now());
    const retried = this.repository.sourceDeletionOperationView(input.operationId);
    if (retried === null) {
      throw new DataLifecycleStateCorrupt();
    }
    return retried;
  }

  /** Explicit maintenance/testing entry; callers may choose immediate pruning. */
  purgeCompletedLifecycleOperations(limit = 100): number {
    return this.repository.purgeCompletedLifecycleOperations(limit);
  }

  /**
   * Restore projection: every retained tombstone is replayed through its
   * owning participants against the staged database, driven by the same
   * claim/execute path as live maintenance. A pending operation is reset in
   * place (older rows may have been reintroduced), never duplicated.
   */
  replayDeletionBarriers(): void {
    const { sourceResolution } = this.requireAttached();
    for (const barrier of this.repository.latestSourceTombstones()) {
      const identity = parseSourceTargetKey(barrier.targetKey);
      if (identity !== null) {
        const liveTarget = sourceResolution.findSourceDeletionTargetForConversation(identity);
        const operationTarget =
          barrier.sourceId === null
            ? this.repository.findLatestSourceIdOperationTargetForConversation(identity)
            : this.repository.findLatestSourceIdOperationTarget(barrier.sourceId);
        const sourceId = barrier.sourceId ?? liveTarget?.sourceId ?? operationTarget?.sourceId;
        if (sourceId !== undefined) {
          if (
            (liveTarget !== null && liveTarget.sourceId !== sourceId) ||
            (operationTarget !== null && operationTarget.sourceId !== sourceId)
          ) {
            throw new DataLifecycleStateCorrupt();
          }
          this.requeueSourceIdDeletionBarrier({
            sourceId,
            conversation: liveTarget?.conversation ?? operationTarget?.conversation ?? identity,
            deletionGeneration: barrier.deletionGeneration,
            sourceGeneration: Math.max(
              barrier.sourceGeneration,
              liveTarget?.sourceGeneration ?? 0,
              operationTarget?.sourceGeneration ?? 0,
            ),
            projectId:
              liveTarget?.projectId ?? operationTarget?.projectId ?? identity.projectId,
          });
          continue;
        }
        // Historical composite tombstones predate the durable SOURCE_ID
        // mapping. They still exclude capture by their exact identity and
        // can only be projected through the legacy-compatible owners.
        const operationId = randomUUID();
        const operation: DeleteSourceTurnScopedOperation = {
          operationKind: 'DELETE_SOURCE',
          targetIdentityKind: 'TURN_SCOPED',
          operationId,
          targetKey: barrier.targetKey,
          conversation: identity,
          deletionGeneration: barrier.deletionGeneration,
          sourceGeneration: barrier.sourceGeneration,
        };
        this.repository.requeueDeletionOperation({
          operationId,
          targetKey: barrier.targetKey,
          conversation: identity,
          deletionGeneration: barrier.deletionGeneration,
          sourceGeneration: barrier.sourceGeneration,
          participantNames: this.supportersFor(operation).map(
            (participant) => participant.participantId,
          ),
        });
        continue;
      }
      const legacyIdentity = parseLegacySourceTargetKey(barrier.targetKey);
      if (legacyIdentity !== null) {
        // Legacy deletes arrive only as already-durable Tombstones while the
        // staging database is offline. Project all owners in one transaction;
        // any owner failure aborts the restore rather than inventing a second
        // compatibility job state machine.
        const operation: DeleteSourceLegacyOperation = {
          operationKind: 'DELETE_SOURCE',
          targetIdentityKind: 'LEGACY_UNSCOPED',
          operationId: randomUUID(),
          targetKey: barrier.targetKey,
          legacy: legacyIdentity,
          deletionGeneration: barrier.deletionGeneration,
          sourceGeneration: barrier.sourceGeneration,
        };
        this.repository.transact(() => {
          for (const participant of this.supportersFor(operation)) {
            participant.apply(operation);
          }
        });
        continue;
      }
      // A non-composite, non-legacy tombstone is the F1-10 manual-file
      // SOURCE_ID barrier. Its source id is intentionally the barrier key;
      // if the staged backup already erased the source, the participants still
      // receive the same durable delete operation and complete idempotently.
      if (barrier.sourceId !== null && barrier.sourceId !== barrier.targetKey) {
        throw new DataLifecycleStateCorrupt();
      }
      const target = sourceResolution.findSourceDeletionTarget(barrier.targetKey) ??
        this.repository.findLatestSourceIdOperationTarget(barrier.targetKey);
      this.requeueSourceIdDeletionBarrier({
        sourceId: barrier.targetKey,
        conversation: target?.conversation ?? null,
        deletionGeneration: barrier.deletionGeneration,
        sourceGeneration: Math.max(barrier.sourceGeneration, target?.sourceGeneration ?? 0),
        projectId: target?.projectId ?? null,
      });
    }
    // Revoke receipts are prospective operational work, not Tombstones. Their
    // grant generation is already authoritative, so they resume through the
    // active stack's normal MAINTENANCE pass after the database switch.
    while (this.repository.pendingDeleteSourceOperationCount() !== 0) {
      const claims = this.repository.claimDueDeleteSourceMaintenance(
        Date.now(),
        100,
        this.claimLeaseMs,
      );
      if (claims.length === 0) {
        // Pending work but nothing claimable means a missing participant or a
        // failed owner scheduled a retry: the staged database is not safe.
        throw new DataLifecycleStateCorrupt();
      }
      let terminal: DeletionTerminalFailure | null = null;
      for (const claim of claims) {
        try {
          this.executeClaimedSync(claim.claimToken);
        } catch (error) {
          const failure = this.failClaimedSync(claim.claimToken, this.errorCode(error));
          if (failure !== null) {
            terminal = failure;
          }
        }
      }
      if (terminal !== null) {
        throw new DataLifecycleStateCorrupt();
      }
    }
  }

  private supportersFor(operation: LifecycleOperation): LifecycleParticipant[] {
    return this.participants.filter((participant) => participant.supports(operation));
  }

  /** Rebuilds a F1-10 SOURCE_ID operation with the complete current registry. */
  private requeueSourceIdDeletionBarrier(input: {
    sourceId: string;
    conversation: ConversationIdentity | null;
    deletionGeneration: number;
    sourceGeneration: number;
    projectId: string | null;
  }): void {
    const operation: DeleteSourceBySourceIdOperation = {
      operationKind: 'DELETE_SOURCE',
      targetIdentityKind: 'SOURCE_ID',
      operationId: randomUUID(),
      targetKey: input.sourceId,
      sourceId: input.sourceId,
      conversation: input.conversation,
      deletionGeneration: input.deletionGeneration,
      sourceGeneration: input.sourceGeneration,
    };
    const supporters = this.supportersFor(operation);
    if (supporters.length === 0) {
      throw new DataLifecycleStateCorrupt();
    }
    this.repository.requeueSourceIdDeletionOperation({
      operationId: operation.operationId,
      sourceId: operation.sourceId,
      conversation: operation.conversation,
      deletionGeneration: operation.deletionGeneration,
      sourceGeneration: operation.sourceGeneration,
      projectId: input.projectId,
      participantNames: supporters.map((participant) => participant.participantId),
    });
  }

  /** The owner-local receipt that closes a REVOKE_USE operation. */
  supports(operation: LifecycleOperation): boolean {
    return operation.operationKind === 'REVOKE_USE';
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.operationKind !== 'REVOKE_USE') {
      throw new DataLifecycleStateCorrupt();
    }
    // A later grant/revoke may already have advanced the epoch; that is still
    // a completed observation of this older prospective revoke, never a
    // reason to roll the grant state backward.
    if (this.currentUseGeneration(operation.useKind) < operation.permissionGeneration) {
      throw new DataLifecycleStateCorrupt();
    }
    return { outcome: 'APPLIED' };
  }

  /** Synchronously drives one operation's due participants (request path). */
  private driveOperationInline(operationId: string, nowMs: number): void {
    while (true) {
      const claimed = this.repository.claimOneForOperation(
        operationId,
        nowMs,
        this.claimLeaseMs,
      );
      if (claimed === null) {
        return;
      }
      try {
        this.executeClaimedSync(claimed.claimToken);
      } catch (error) {
        this.failClaimedSync(claimed.claimToken, this.errorCode(error));
        return;
      }
    }
  }

  /**
   * Runs one claimed participant and commits its receipt in the same owner
   * transaction. The LifecycleParticipant type forbids async effects here;
   * a thrown error rolls the effect and leaves the receipt claimable/failable.
   */
  private executeClaimedSync(claimToken: string): void {
    const work = this.repository.claimedWorkByToken(claimToken);
    if (work === null) {
      throw new DataLifecycleStateCorrupt();
    }
    const participant = this.participantsById.get(work.participantName);
    if (participant === undefined) {
      this.failClaimedSync(claimToken, 'LIFECYCLE_PARTICIPANT_MISSING');
      return;
    }
    this.repository.transact(() => {
      participant.apply(work.operation);
      this.repository.completeClaimedParticipant(claimToken);
    });
  }

  private failClaimedSync(
    claimToken: string,
    errorCode: string,
  ): DeletionTerminalFailure | null {
    const { retryPolicy } = this.requireAttached();
    const work = this.repository.claimedWorkByToken(claimToken);
    if (work === null) {
      return null;
    }
    const attempts = work.attempts + 1;
    const terminal = attempts >= retryPolicy.maxAttempts;
    const failedAtMs = Date.now();
    this.repository.failClaimedParticipant(claimToken, {
      errorCode,
      nextRetryAtMs: terminal
        ? null
        : failedAtMs + retryPolicy.delayMs(attempts, work.operation.operationId),
      terminal,
      failedAtMs,
    });
    if (!terminal) {
      return null;
    }
    const failure: DeletionTerminalFailure = {
      operationId: work.operation.operationId,
      targetKey: work.operation.targetKey,
      participantName: work.participantName,
      errorCode,
      attempts,
    };
    this.onTerminalFailure?.(failure);
    return failure;
  }

  private errorCode(error: unknown): string {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
    ) {
      return error.code;
    }
    return error instanceof Error ? error.name : 'LIFECYCLE_PARTICIPANT_FAILED';
  }
}
