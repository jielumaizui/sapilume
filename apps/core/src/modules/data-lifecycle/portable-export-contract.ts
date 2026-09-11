/** Snapshot-only, non-secret DataLifecycle facts that SAPPA01 may carry. */
export interface PortableRestoreEpoch {
  readonly restoreEpoch: number;
}

export interface PortableDeletionGeneration {
  readonly targetType: 'source' | 'USER';
  readonly targetKey: string;
  readonly generation: number;
  readonly updatedAtMs: number;
}

export interface PortableDeletionTombstone {
  readonly tombstoneId: string;
  readonly targetType: 'source';
  readonly targetKey: string;
  readonly generation: number;
  readonly sourceGeneration: number;
  readonly sourceId: string;
  readonly createdAtMs: number;
}

/**
 * Narrow read seam over the already-created SQLite snapshot. It exposes no
 * grant, lease, approval, operation, or payload state.
 */
export interface DataLifecyclePortableExportReadPort {
  restoreEpoch(): PortableRestoreEpoch;
  deletionGenerations(order: 'record' | 'key'): Iterable<PortableDeletionGeneration>;
  deletionTombstones(order: 'record' | 'key'): Iterable<PortableDeletionTombstone>;
}
