import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import {
  recordActivityWithAttention,
  type ActivitySupportProjection,
  type ActivitySupportWarning,
} from '../support/activity-log-support.js';

export interface SourceDeletionCommandResult {
  readonly operationId: string;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
  readonly status: 'pending' | 'completed' | 'failed';
  readonly completed: boolean;
  readonly warningCode: ActivitySupportWarning | null;
}

/**
 * Narrow application coordinator for one destructive user command.  It
 * preserves DataLifecycle as the sole deletion authority and makes the
 * best-effort Activity projection observable without letting it falsify an
 * already-committed deletion receipt.
 */
export class SourceDeletionCommandCoordinator {
  constructor(
    private readonly dependencies: {
      readonly dataLifecycle: DataLifecycle;
      readonly activitySupport: ActivitySupportProjection;
    },
  ) {}

  request(input: {
    readonly sourceId: string;
    readonly expectedSourceGeneration: number;
  }): SourceDeletionCommandResult {
    const deletion = this.dependencies.dataLifecycle.requestDeleteSource(
      input.sourceId,
      input.expectedSourceGeneration,
    );
    const support = recordActivityWithAttention(
      this.dependencies.activitySupport,
      'SOURCE_DELETE_REQUESTED',
      'source',
      input.sourceId,
      `deletion generation ${deletion.generation}; ${deletion.status}`,
    );
    return {
      operationId: deletion.operationId,
      deletionGeneration: deletion.generation,
      sourceGeneration: deletion.sourceGeneration,
      status: deletion.status,
      completed: deletion.completed,
      warningCode: support.warning,
    };
  }
}
