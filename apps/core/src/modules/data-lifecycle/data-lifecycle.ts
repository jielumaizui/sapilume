import {
  DATA_USE_KINDS,
  sourceTargetKey,
  type DataUseKind,
  type DataUsePermissionView,
  type DataUseState,
} from './data-lifecycle-contract.js';

export type { DataUseKind, DataUsePermissionView, DataUseState } from './data-lifecycle-contract.js';

/** DataLifecycle persistence seam; implementations may only mutate dl_* state. */
export interface DataLifecycleRepository {
  /** Runs the callback inside one database transaction. */
  transact<T>(operation: () => T): T;
  getPermission(useKind: DataUseKind): DataUsePermissionView | null;
  transitionPermission(useKind: DataUseKind, from: DataUseState, to: DataUseState): boolean;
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
}

/** LifecycleParticipant (v2.2): each owner propagates deletion idempotently. */
export interface LifecycleParticipant {
  propagateSourceDeletion(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void;
}

/** Narrow read of a source's current generation for tombstone pinning. */
export interface SourceGenerationPort {
  currentSourceGeneration(agentRegistrationId: string, nativeSessionId: string): number | null;
}

/**
 * The result of a synchronous eligibility check (v2.2 DataEligibilityPort).
 * `generation` identifies the permission epoch: a consumer that snapshot an
 * earlier generation can detect a later grant/revoke by comparing values.
 */
export interface DataEligibility {
  readonly eligible: boolean;
  readonly generation: number;
}

export interface DataEligibilityPort {
  checkEligibility(useKind: DataUseKind): DataEligibility;
}

export class DataLifecycleStateCorrupt extends Error {
  readonly code = 'DATA_LIFECYCLE_STATE_CORRUPT';

  constructor() {
    super('The authoritative DataLifecycle state is missing or invalid');
    this.name = 'DataLifecycleStateCorrupt';
  }
}

/**
 * DataLifecycle (F0-02): the two F0 DataUsePermissions with independent
 * generations, default deny, and prospective revocation. RunStop, Deletion
 * and LifecycleParticipant arrive with their own consumers (F0-07+).
 */
export class DataLifecycle implements DataEligibilityPort {
  private participants: LifecycleParticipant[] = [];
  private sourceGenerations: SourceGenerationPort | null = null;

  constructor(private readonly repository: DataLifecycleRepository) {}

  /** Composition-time wiring: participants and the generation read port. */
  attachLifecycle(
    participants: LifecycleParticipant[],
    sourceGenerations: SourceGenerationPort,
  ): void {
    if (this.participants.length > 0) {
      throw new Error('lifecycle participants are already attached');
    }
    this.participants = participants;
    this.sourceGenerations = sourceGenerations;
  }

  getPermissions(): DataUsePermissionView[] {
    return DATA_USE_KINDS.map((useKind) => this.currentPermission(useKind));
  }

  grantUse(useKind: DataUseKind): DataUsePermissionView {
    return this.change(useKind, 'granted');
  }

  revokeUse(useKind: DataUseKind): DataUsePermissionView {
    return this.change(useKind, 'revoked');
  }

  checkEligibility(useKind: DataUseKind): DataEligibility {
    const current = this.currentPermission(useKind);
    return { eligible: current.state === 'granted', generation: current.generation };
  }

  private change(useKind: DataUseKind, target: DataUseState): DataUsePermissionView {
    const current = this.currentPermission(useKind);
    if (current.state === target) {
      // Idempotent replay: the epoch only advances on a real state change.
      return current;
    }
    if (!this.repository.transitionPermission(useKind, current.state, target)) {
      throw new DataLifecycleStateCorrupt();
    }
    return this.currentPermission(useKind);
  }

  private currentPermission(useKind: DataUseKind): DataUsePermissionView {
    const row = this.repository.getPermission(useKind);
    if (row === null) {
      // Default deny is the seeded baseline; a missing row is corruption, not
      // a hidden default.
      throw new DataLifecycleStateCorrupt();
    }
    return row;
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
  requestDeleteSource(agentRegistrationId: string, nativeSessionId: string): {
    generation: number;
    sourceGeneration: number;
  } {
    const targetKey = sourceTargetKey(agentRegistrationId, nativeSessionId);
    const sourceGeneration =
      this.sourceGenerations?.currentSourceGeneration(agentRegistrationId, nativeSessionId) ?? 0;
    // DeletionGeneration and its Tombstone commit in one transaction; only
    // then does propagation start.
    const generation = this.repository.transact(() => {
      const nextGeneration = this.repository.bumpDeletionGeneration('source', targetKey);
      this.repository.insertTombstone({
        targetType: 'source',
        targetKey,
        generation: nextGeneration,
        sourceGeneration,
      });
      return nextGeneration;
    });
    for (const participant of this.participants) {
      participant.propagateSourceDeletion(agentRegistrationId, nativeSessionId, sourceGeneration);
    }
    return { generation, sourceGeneration };
  }
}
