import { cleanupAndRethrow } from '../support/resource-cleanup.js';

/** A failed validation still owns a physical reader or its exact artifact cleanup. */
export class ArtifactMaterializationRetirementPending extends Error {
  constructor(
    readonly retirement: Promise<void>,
    cause: unknown,
  ) {
    super('ARTIFACT_MATERIALIZATION_RETIREMENT_PENDING', { cause });
    this.name = 'ArtifactMaterializationRetirementPending';
    // Consumers observe this same promise even when it settles before they see the error.
    void retirement.catch(() => undefined);
  }
}

/** Inspect only bounded causal errors; outer retirement already includes its cause's resources. */
export function artifactMaterializationRetirements(error: unknown): {
  readonly retirements: readonly ArtifactMaterializationRetirementPending[];
  readonly inspectionIncomplete: boolean;
} {
  const queue = [error];
  const seen = new Set<object>();
  const retirements = new Map<Promise<void>, ArtifactMaterializationRetirementPending>();
  let scheduled = 1;
  let inspectionIncomplete = false;
  const add = (value: unknown): void => {
    if (scheduled >= 64) inspectionIncomplete = true;
    else {
      queue.push(value);
      scheduled += 1;
    }
  };
  while (queue.length > 0) {
    const next = queue.pop();
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    if (next instanceof ArtifactMaterializationRetirementPending) {
      retirements.set(next.retirement, next);
      continue;
    }
    if (next instanceof AggregateError) {
      for (const entry of next.errors) {
        add(entry);
        if (inspectionIncomplete) break;
      }
    }
    if (next instanceof Error && next.cause !== undefined) add(next.cause);
  }
  return { retirements: [...retirements.values()], inspectionIncomplete };
}

/** Joins every reader outcome before cleanup, including a rejection that has already settled. */
export function deferArtifactMaterializationRetirement(error: unknown, finish: () => void): void {
  const pending = artifactMaterializationRetirements(error);
  if (pending.inspectionIncomplete) throw new Error('ARTIFACT_RETIREMENT_ERROR_INSPECTION_INCOMPLETE', { cause: error });
  if (pending.retirements.length === 0) return;
  const retirement = Promise.allSettled(pending.retirements.map((item) => item.retirement)).then((outcomes) => {
    const failures: unknown[] = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
    try {
      finish();
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    if (failures.length > 0) throw new AggregateError([error, ...failures], 'artifact deferred retirement failed');
  });
  throw new ArtifactMaterializationRetirementPending(retirement, error);
}

/** The installation caller keeps its existing baton until all preparation resources retire. */
export function finishArtifactMaterializationScope(failure: { readonly error: unknown } | null, release: () => void): void {
  if (failure !== null) {
    deferArtifactMaterializationRetirement(failure.error, release);
    cleanupAndRethrow(failure.error, 'artifact preparation and lock release failed', [release]);
  }
  release();
}
