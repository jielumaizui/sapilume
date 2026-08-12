import type { DataLifecycleOwnerGenerations } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  READ_MODEL_SPACES,
  type ReadModelProjectionStatus,
  type ReadModelReadiness,
  type ReadModelSpace,
  type ReadModelStatus,
} from './read-model-contract.js';
import type { ReadModelStore } from './read-model-store.js';

/** Stateless server-side composition of Support projection state and live DataLifecycle fences. */
export class ReadModelStatusReader {
  constructor(
    private readonly store: Pick<ReadModelStore, 'status'>,
    private readonly ownerGenerations: () => DataLifecycleOwnerGenerations,
  ) {}

  status(space: ReadModelSpace): ReadModelStatus {
    return { ...this.projectionStatus(space), ...this.ownerGenerations() };
  }

  all(): Readonly<Record<ReadModelSpace, ReadModelStatus>> {
    const generations = this.ownerGenerations();
    return Object.fromEntries(READ_MODEL_SPACES.map((space) => [
      space,
      { ...this.projectionStatus(space), ...generations },
    ])) as Record<ReadModelSpace, ReadModelStatus>;
  }

  private projectionStatus(space: ReadModelSpace): ReadModelProjectionStatus {
    const own = this.store.status(space);
    if (space !== 'garden') return own;
    const sources = this.store.status('sources');
    const readiness = worstReadiness(own.readiness, sources.readiness);
    return {
      ...own,
      displayCacheGeneration:
        own.displayCacheGeneration + sources.displayCacheGeneration,
      readiness,
      backlogCount: own.backlogCount + sources.backlogCount,
      lastErrorCode: readiness === own.readiness ? own.lastErrorCode : sources.lastErrorCode,
    };
  }
}

const READINESS_SEVERITY: Readonly<Record<ReadModelReadiness, number>> = {
  CURRENT: 0,
  UPDATING: 1,
  DEGRADED: 2,
  FAILED: 3,
};

function worstReadiness(
  left: ReadModelReadiness,
  right: ReadModelReadiness,
): ReadModelReadiness {
  return READINESS_SEVERITY[left] >= READINESS_SEVERITY[right] ? left : right;
}
