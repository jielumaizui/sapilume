import {
  DATA_USE_KINDS,
  type DataUseKind,
  type DataUsePermissionView,
  type DataUseState,
} from './data-lifecycle-contract.js';

export type { DataUseKind, DataUsePermissionView, DataUseState } from './data-lifecycle-contract.js';

/** DataLifecycle persistence seam; implementations may only mutate dl_* state. */
export interface DataLifecycleRepository {
  getPermission(useKind: DataUseKind): DataUsePermissionView | null;
  transitionPermission(useKind: DataUseKind, from: DataUseState, to: DataUseState): boolean;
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
  constructor(private readonly repository: DataLifecycleRepository) {}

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
}
