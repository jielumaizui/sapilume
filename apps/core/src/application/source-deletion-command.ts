import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import {
  SourceDeletionTargetStale,
  SourceDeletionTargetUnknown,
  type DataLifecycle,
} from '../modules/data-lifecycle/data-lifecycle.js';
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
 * Composition owns the cross-owner transaction, but no business table: the
 * DataLifecycle barrier and SourceEvidence unreadable state commit together.
 * Physical Source content is then removed through the durable owner receipt.
 */
export class SourceDeletionCommandCoordinator {
  constructor(
    private readonly dependencies: {
      readonly transact: <T>(operation: () => T) => T;
      readonly dataLifecycle: DataLifecycle;
      readonly sourceEvidence: SourceEvidence;
      readonly activitySupport: ActivitySupportProjection;
    },
  ) {}

  request(input: {
    readonly sourceId: string;
    readonly expectedSourceGeneration: number;
  }): SourceDeletionCommandResult {
    const operation = this.dependencies.transact(() => {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(input.sourceId);
      if (target === null) throw new SourceDeletionTargetUnknown(input.sourceId);
      if (target.sourceGeneration !== input.expectedSourceGeneration) {
        throw new SourceDeletionTargetStale(
          input.sourceId,
          input.expectedSourceGeneration,
          target.sourceGeneration,
        );
      }
      const pending = this.dependencies.sourceEvidence.markSourceDeletePending(
        input.sourceId,
        input.expectedSourceGeneration,
      );
      return this.dependencies.dataLifecycle.beginSourceDeletion(
        input.sourceId,
        pending.sourceGeneration,
      );
    });

    const deletion = this.dependencies.dataLifecycle.driveSourceDeletion(operation.operationId);
    const support = recordActivityWithAttention(
      this.dependencies.activitySupport,
      'SOURCE_DELETE_REQUESTED',
      'source',
      input.sourceId,
      `deletion generation ${deletion.deletionGeneration}; ${deletion.status}`,
    );
    return {
      operationId: deletion.operationId,
      deletionGeneration: deletion.deletionGeneration,
      sourceGeneration: deletion.sourceGeneration,
      status: deletion.status,
      completed: deletion.completed,
      warningCode: support.warning,
    };
  }
}
