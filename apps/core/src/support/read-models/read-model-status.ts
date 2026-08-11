import type { DataLifecycleOwnerGenerations } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  READ_MODEL_SPACES,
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
    return { ...this.store.status(space), ...this.ownerGenerations() };
  }

  all(): Readonly<Record<ReadModelSpace, ReadModelStatus>> {
    const generations = this.ownerGenerations();
    return Object.fromEntries(READ_MODEL_SPACES.map((space) => [
      space,
      { ...this.store.status(space), ...generations },
    ])) as Record<ReadModelSpace, ReadModelStatus>;
  }
}
