import { randomUUID } from 'node:crypto';
import {
  DATA_USE_KINDS,
  DataUseScopeSchema,
  GrantDataUseCommandSchema,
  parseLegacySourceTargetKey,
  parseSourceTargetKey,
  sourceTargetKey,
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
 * propagation seam. F1-03 registers only synchronous SQLite owners: their
 * `apply` performs every owner write before returning an already-settled
 * promise, so DataLifecycle can commit the propagation effect and the
 * participant receipt in one transaction. A participant that truly suspends
 * violates that composition contract and lands with its own later design.
 */
export interface LifecycleParticipant {
  readonly participantId: string;
  supports(operation: LifecycleOperation): boolean;
  apply(operation: LifecycleOperation): Promise<ParticipantResult>;
}

/** The resolution a DELETE_SOURCE request needs from the SourceEvidence owner. */
export interface SourceDeletionTarget {
  readonly sourceId: string;
  readonly sourceGeneration: number;
  readonly conversation: ConversationIdentity | null;
}

export interface SourceDeletionResolutionPort {
  findSourceDeletionTarget(sourceId: string): SourceDeletionTarget | null;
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
  getDeletionGeneration(targetType: string, targetKey: string): number;
  bumpDeletionGeneration(targetType: string, targetKey: string): number;
  insertTombstone(input: {
    targetType: string;
    targetKey: string;
    generation: number;
    sourceGeneration: number;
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
    participantNames: readonly string[];
  }): void;
  claimDueMaintenance(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[];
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
  failedDeletionOperations(): DeletionTerminalFailure[];
  latestSourceTombstones(): Array<{
    targetKey: string;
    deletionGeneration: number;
    sourceGeneration: number;
  }>;
  requeueDeletionOperation(input: {
    operationId: string;
    targetKey: string;
    conversation: ConversationIdentity;
    deletionGeneration: number;
    sourceGeneration: number;
    participantNames: readonly string[];
  }): void;
  pendingDeletionOperationCount(): number;
  purgeCompletedDeletionOperations(limit: number): number;
  /** Repair-path resolution for a source whose rows were already erased. */
  findLatestSourceIdOperationTarget(sourceId: string): SourceDeletionTarget | null;
}

export interface MaintenanceClaim {
  readonly operationId: string;
  readonly participantName: string;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
}

export type DeletionOperationStatus = 'pending' | 'completed' | 'failed';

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

/** F1-03 deletes conversation sources; file-source barrier keys land in F1-10. */
export class SourceDeletionTargetUnsupported extends Error {
  readonly code = 'SOURCE_DELETION_TARGET_UNSUPPORTED';

  constructor(readonly sourceId: string) {
    super(`Source ${sourceId} has no conversation identity for a deletion barrier`);
    this.name = 'SourceDeletionTargetUnsupported';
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
export class DataLifecycle implements DataEligibilityPort, OwnerWorkParticipant {
  readonly participantId = 'data-lifecycle';
  readonly lane = 'MAINTENANCE' as const;

  private participants: LifecycleParticipant[] = [];
  private participantsById = new Map<string, LifecycleParticipant>();
  private sourceResolution: SourceDeletionResolutionPort | null = null;
  private deletionRetryPolicy: DeletionRetryPolicy | null = null;
  private claimLeaseMs = 0;
  private onTerminalFailure: ((failure: DeletionTerminalFailure) => void) | null = null;
  private lifecycleAttached = false;

  constructor(
    private readonly repository: DataLifecycleRepository,
    private readonly profileFingerprints: ProfileFingerprintPort | null = null,
  ) {}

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
    this.participants = [...input.participants];
    this.participantsById = new Map(
      input.participants.map((participant) => [participant.participantId, participant]),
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
      return grant;
    });
  }

  /**
   * Revokes one grant prospectively: already-claimed work keeps its frozen
   * snapshot, every new check sees the bumped epoch. Revoking an already
   * revoked grant is idempotent and does not advance the epoch.
   */
  revokeGrant(permissionId: string): DataUseGrant {
    return this.repository.transact(() => {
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
      const updated = this.repository.findGrantById(permissionId);
      if (updated === null || updated.state !== 'revoked' || updated.generation !== generation) {
        throw new DataLifecycleStateCorrupt();
      }
      return updated;
    });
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
  requestDeleteSource(sourceId: string): {
    generation: number;
    sourceGeneration: number;
    status: DeletionOperationStatus;
    completed: boolean;
  } {
    const { sourceResolution } = this.requireAttached();
    const target =
      sourceResolution.findSourceDeletionTarget(sourceId) ??
      this.repository.findLatestSourceIdOperationTarget(sourceId);
    if (target === null) {
      throw new SourceDeletionTargetUnknown(sourceId);
    }
    if (target.conversation === null) {
      throw new SourceDeletionTargetUnsupported(sourceId);
    }
    const conversation = target.conversation;
    const barrierKey = sourceTargetKey(conversation);
    const priorBarrier = this.repository.latestTombstone('source', barrierKey);
    const sourceGeneration = Math.max(
      target.sourceGeneration,
      priorBarrier?.sourceGeneration ?? 0,
    );
    const operationId = randomUUID();
    const generation = this.repository.transact(() => {
      const nextGeneration = this.repository.bumpDeletionGeneration('source', barrierKey);
      this.repository.insertTombstone({
        targetType: 'source',
        targetKey: barrierKey,
        generation: nextGeneration,
        sourceGeneration,
      });
      const operation: DeleteSourceBySourceIdOperation = {
        operationKind: 'DELETE_SOURCE',
        targetIdentityKind: 'SOURCE_ID',
        operationId,
        targetKey: sourceId,
        sourceId,
        conversation,
        deletionGeneration: nextGeneration,
        sourceGeneration,
      };
      this.repository.createDeletionOperation({
        operationId,
        targetIdentityKind: 'SOURCE_ID',
        targetKey: sourceId,
        sourceId,
        conversation,
        deletionGeneration: nextGeneration,
        sourceGeneration,
        participantNames: this.supportersFor(operation).map(
          (participant) => participant.participantId,
        ),
      });
      return nextGeneration;
    });
    this.driveOperationInline(operationId, Date.now());
    const status = this.repository.deletionOperationStatus(operationId);
    return {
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
    this.repository.purgeCompletedDeletionOperations(100);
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
    const applied = this.executeClaimedSync(claim.claimToken);
    // F1-03 participants settle synchronously; awaiting surfaces a contract
    // violation as a claim error instead of a silent success.
    if (applied !== null) {
      await applied;
    }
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

  /** Tombstones remain authoritative; completed propagation receipts do not. */
  purgeCompletedDeletionOperations(limit = 100): number {
    return this.repository.purgeCompletedDeletionOperations(limit);
  }

  /**
   * Restore projection: every retained tombstone is replayed through its
   * owning participants against the staged database, driven by the same
   * claim/execute path as live maintenance. A pending operation is reset in
   * place (older rows may have been reintroduced), never duplicated.
   */
  replayDeletionBarriers(): void {
    this.requireAttached();
    for (const barrier of this.repository.latestSourceTombstones()) {
      const identity = parseSourceTargetKey(barrier.targetKey);
      if (identity !== null) {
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
      if (legacyIdentity === null) {
        throw new DataLifecycleStateCorrupt();
      }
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
          const applied = participant.apply(operation);
          applied.then(undefined, () => undefined);
        }
      });
    }
    while (this.repository.pendingDeletionOperationCount() !== 0) {
      const claims = this.repository.claimDueMaintenance(Date.now(), 100, this.claimLeaseMs);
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
    while (this.repository.purgeCompletedDeletionOperations(100) > 0) {
      // Drain every completed operational receipt; Tombstones are retained.
    }
  }

  private supportersFor(operation: LifecycleOperation): LifecycleParticipant[] {
    return this.participants.filter((participant) => participant.supports(operation));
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
   * Runs one claimed participant and commits its receipt. Returns the
   * participant's apply promise so async callers can surface a contract
   * violation; F1-03 participants settle synchronously inside the
   * transaction, which is what keeps effect and receipt atomic.
   */
  private executeClaimedSync(claimToken: string): Promise<ParticipantResult> | null {
    const work = this.repository.claimedWorkByToken(claimToken);
    if (work === null) {
      throw new DataLifecycleStateCorrupt();
    }
    const participant = this.participantsById.get(work.participantName);
    if (participant === undefined) {
      this.failClaimedSync(claimToken, 'LIFECYCLE_PARTICIPANT_MISSING');
      return null;
    }
    let applied: Promise<ParticipantResult> | null = null;
    this.repository.transact(() => {
      applied = participant.apply(work.operation);
      applied.then(undefined, () => undefined);
      this.repository.completeClaimedParticipant(claimToken);
    });
    return applied;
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
