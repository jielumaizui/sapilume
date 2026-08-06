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

export type { DataUseGrant, DataUseKind, DataUseScope } from './data-lifecycle-contract.js';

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
  createDeletionOperation(input: SourceDeletion & {
    operationId: string;
    targetKey: string;
    participantNames: readonly string[];
  }): void;
  dueDeletionOperationIds(nowMs: number, limit: number): string[];
  nextDeletionParticipant(
    operationId: string,
    nowMs: number,
  ): { deletion: DurableSourceDeletion; participantName: string; attempts: number } | null;
  completeDeletionParticipant(operationId: string, participantName: string): void;
  recordDeletionParticipantFailure(input: {
    operationId: string;
    participantName: string;
    nextRetryAtMs: number | null;
    errorCode: string;
    terminal: boolean;
    failedAtMs: number;
  }): void;
  deletionOperationStatus(operationId: string): DeletionOperationStatus;
  failedDeletionOperations(): DeletionTerminalFailure[];
  latestSourceTombstones(): Array<{
    targetKey: string;
    deletionGeneration: number;
    sourceGeneration: number;
  }>;
  requeueDeletionOperation(input: SourceDeletion & {
    operationId: string;
    targetKey: string;
    participantNames: readonly string[];
  }): void;
  pendingDeletionOperationCount(): number;
  purgeCompletedDeletionOperations(limit: number): number;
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

export interface DeletionResumeResult {
  readonly attemptedOperations: number;
  readonly terminalFailures: readonly DeletionTerminalFailure[];
}

/** LifecycleParticipant (v2.2): each owner propagates deletion idempotently. */
export interface LifecycleParticipant {
  readonly participantName: string;
  propagateSourceDeletion(input: SourceDeletion): void;
  /** Projects a pre-ConnectorTurn Tombstone onto legacy-unscoped rows. */
  propagateLegacySourceDeletion(input: LegacySourceDeletion): void;
}

export interface SourceDeletion extends ConversationIdentity {
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

export interface LegacySourceDeletion extends LegacySourceIdentity {
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

/**
 * Durable work may predate ConnectorTurn. Its scope remains explicit so an
 * in-flight legacy deletion is resumed through the existing legacy owner
 * contract instead of being discarded or assigned an invented turn.
 */
export type DurableSourceDeletion =
  | {
      readonly identityScope: 'TURN_SCOPED';
      readonly targetKey: string;
      readonly deletion: SourceDeletion;
    }
  | {
      readonly identityScope: 'LEGACY_UNSCOPED';
      readonly targetKey: string;
      readonly deletion: LegacySourceDeletion;
    };

/** Narrow read of a source's current generation for tombstone pinning. */
export interface SourceGenerationPort {
  currentSourceGeneration(identity: ConversationIdentity): number | null;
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
 * DataLifecycle (F1-02): scoped DataUse grants with a per-use-kind
 * generation epoch. No matching active grant means default deny; grant-set
 * changes bump only that use kind's epoch; DeletionGeneration stays an
 * independent counter and its barrier always wins over a frozen permission
 * snapshot.
 */
export class DataLifecycle implements DataEligibilityPort {
  private participants: LifecycleParticipant[] = [];
  private participantsByName = new Map<string, LifecycleParticipant>();
  private sourceGenerations: SourceGenerationPort | null = null;
  private deletionRetryPolicy: DeletionRetryPolicy | null = null;
  private lifecycleAttached = false;

  constructor(
    private readonly repository: DataLifecycleRepository,
    private readonly profileFingerprints: ProfileFingerprintPort | null = null,
  ) {}

  /** Composition-time wiring: participants and the generation read port. */
  attachLifecycle(
    participants: LifecycleParticipant[],
    sourceGenerations: SourceGenerationPort,
    retryPolicy: DeletionRetryPolicy,
  ): void {
    if (this.lifecycleAttached) {
      throw new Error('lifecycle participants are already attached');
    }
    if (
      participants.length === 0 ||
      participants.some((participant) => participant.participantName.length === 0) ||
      new Set(participants.map((participant) => participant.participantName)).size !==
        participants.length
    ) {
      throw new Error('lifecycle participant names must be non-empty and unique');
    }
    if (!Number.isInteger(retryPolicy.maxAttempts) || retryPolicy.maxAttempts < 1) {
      throw new Error('deletion retry policy must be bounded');
    }
    this.participants = participants;
    this.participantsByName = new Map(
      participants.map((participant) => [participant.participantName, participant]),
    );
    this.sourceGenerations = sourceGenerations;
    this.deletionRetryPolicy = retryPolicy;
    this.lifecycleAttached = true;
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
   * Deletes a conversation source: the DeletionGeneration/Tombstone commit
   * first (same transaction), then every LifecycleParticipant propagates.
   * Late content from the old generation can never be written back.
   */
  requestDeleteSource(identity: ConversationIdentity): {
    generation: number;
    sourceGeneration: number;
    status: DeletionOperationStatus;
    completed: boolean;
  } {
    if (
      this.participants.length === 0 ||
      this.sourceGenerations === null ||
      this.deletionRetryPolicy === null
    ) {
      throw new Error('lifecycle participants are not attached');
    }
    const targetKey = sourceTargetKey(identity);
    const priorBarrier = this.repository.latestTombstone('source', targetKey);
    const sourceGeneration = Math.max(
      this.sourceGenerations.currentSourceGeneration(identity) ?? 0,
      priorBarrier?.sourceGeneration ?? 0,
    );
    // DeletionGeneration and its Tombstone commit in one transaction; only
    // then does propagation start.
    const operationId = randomUUID();
    const generation = this.repository.transact(() => {
      const nextGeneration = this.repository.bumpDeletionGeneration('source', targetKey);
      this.repository.insertTombstone({
        targetType: 'source',
        targetKey,
        generation: nextGeneration,
        sourceGeneration,
      });
      this.repository.createDeletionOperation({
        operationId,
        targetKey,
        ...identity,
        deletionGeneration: nextGeneration,
        sourceGeneration,
        participantNames: this.participants.map((participant) => participant.participantName),
      });
      return nextGeneration;
    });
    this.resumeDeletionOperation(operationId, Date.now());
    const status = this.repository.deletionOperationStatus(operationId);
    return {
      generation,
      sourceGeneration,
      status,
      completed: status === 'completed',
    };
  }

  /** Resume due durable deletion work. Effects and completion receipts commit together. */
  resumePendingDeletions(nowMs = Date.now(), limit = 100): DeletionResumeResult {
    if (this.deletionRetryPolicy === null) {
      throw new Error('lifecycle participants are not attached');
    }
    const operationIds = this.repository.dueDeletionOperationIds(nowMs, limit);
    const terminalFailures: DeletionTerminalFailure[] = [];
    for (const operationId of operationIds) {
      const failure = this.resumeDeletionOperation(operationId, nowMs);
      if (failure !== null) {
        terminalFailures.push(failure);
      }
    }
    return { attemptedOperations: operationIds.length, terminalFailures };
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
   * owning participants against the staged database. Completed receipts from
   * the archived timeline are reset because older rows may just have been
   * reintroduced by the restore.
   */
  replayDeletionBarriers(): void {
    if (!this.lifecycleAttached) {
      throw new Error('lifecycle participants are not attached');
    }
    for (const barrier of this.repository.latestSourceTombstones()) {
      const identity = parseSourceTargetKey(barrier.targetKey);
      if (identity !== null) {
        this.repository.requeueDeletionOperation({
          operationId: randomUUID(),
          targetKey: barrier.targetKey,
          ...identity,
          deletionGeneration: barrier.deletionGeneration,
          sourceGeneration: barrier.sourceGeneration,
          participantNames: this.participants.map((participant) => participant.participantName),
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
      this.repository.transact(() => {
        for (const participant of this.participants) {
          participant.propagateLegacySourceDeletion({
            ...legacyIdentity,
            deletionGeneration: barrier.deletionGeneration,
            sourceGeneration: barrier.sourceGeneration,
          });
        }
      });
    }
    const now = Date.now();
    while (this.repository.pendingDeletionOperationCount() !== 0) {
      const result = this.resumePendingDeletions(now, 100);
      // A restore must finish every owner projection now. No due work means
      // a missing participant or failed owner scheduled a retry, so the
      // staged database is not safe to adopt.
      if (result.attemptedOperations === 0 || result.terminalFailures.length !== 0) {
        throw new DataLifecycleStateCorrupt();
      }
    }
    while (this.repository.purgeCompletedDeletionOperations(100) > 0) {
      // Drain every completed operational receipt; Tombstones are retained.
    }
  }

  private resumeDeletionOperation(
    operationId: string,
    nowMs: number,
  ): DeletionTerminalFailure | null {
    const retryPolicy = this.deletionRetryPolicy;
    if (retryPolicy === null) {
      throw new Error('lifecycle participants are not attached');
    }
    while (true) {
      const work = this.repository.nextDeletionParticipant(operationId, nowMs);
      if (work === null) {
        return null;
      }
      const participant = this.participantsByName.get(work.participantName);
      if (participant === undefined) {
        const attempts = work.attempts + 1;
        const terminal = attempts >= retryPolicy.maxAttempts;
        this.repository.recordDeletionParticipantFailure({
          operationId,
          participantName: work.participantName,
          nextRetryAtMs: terminal
            ? null
            : nowMs + retryPolicy.delayMs(attempts, operationId),
          errorCode: 'LIFECYCLE_PARTICIPANT_MISSING',
          terminal,
          failedAtMs: nowMs,
        });
        return terminal
          ? {
              operationId,
              targetKey: work.deletion.targetKey,
              participantName: work.participantName,
              errorCode: 'LIFECYCLE_PARTICIPANT_MISSING',
              attempts,
            }
          : null;
      }
      try {
        this.repository.transact(() => {
          if (work.deletion.identityScope === 'TURN_SCOPED') {
            participant.propagateSourceDeletion(work.deletion.deletion);
          } else {
            participant.propagateLegacySourceDeletion(work.deletion.deletion);
          }
          this.repository.completeDeletionParticipant(operationId, work.participantName);
        });
      } catch (error) {
        const code =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          typeof error.code === 'string'
            ? error.code
            : error instanceof Error
              ? error.name
              : 'LIFECYCLE_PARTICIPANT_FAILED';
        const attempts = work.attempts + 1;
        const terminal = attempts >= retryPolicy.maxAttempts;
        this.repository.recordDeletionParticipantFailure({
          operationId,
          participantName: work.participantName,
          nextRetryAtMs: terminal
            ? null
            : nowMs + retryPolicy.delayMs(attempts, operationId),
          errorCode: code,
          terminal,
          failedAtMs: nowMs,
        });
        return terminal
          ? {
              operationId,
              targetKey: work.deletion.targetKey,
              participantName: work.participantName,
              errorCode: code,
              attempts,
            }
          : null;
      }
    }
  }
}
