import type { SqliteConnectorInboxRepository } from '../../adapters/sqlite/connector-inbox-repository.js';
import type {
  LifecycleOperation,
  ParticipantResult,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import { DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';

/**
 * Deletion boundary for connector-owned transient state. Live deletion and
 * restore projection share this exact owner path; restore never reproduces
 * its SQL in a helper. F1-03 registers only synchronous owners: apply
 * performs every write before returning an already-settled promise, so the
 * DataLifecycle transaction commits effect and receipt atomically.
 */
export class ConnectorCaptureLifecycle {
  readonly participantId = 'connector-capture';

  constructor(
    private readonly inbox: SqliteConnectorInboxRepository,
    private readonly turns: ConnectorTurns,
  ) {}

  supports(operation: LifecycleOperation): boolean {
    return (
      operation.operationKind === 'DELETE_SOURCE' &&
      (operation.targetIdentityKind !== 'SOURCE_ID' || operation.conversation !== null)
    );
  }

  apply(operation: LifecycleOperation): Promise<ParticipantResult> {
    if (operation.operationKind !== 'DELETE_SOURCE' || !this.supports(operation)) {
      throw new DataLifecycleStateCorrupt();
    }
    if (operation.targetIdentityKind === 'LEGACY_UNSCOPED') {
      this.inbox.applyLegacyTombstone({
        ...operation.legacy,
        deletionGeneration: operation.deletionGeneration,
        sourceGeneration: operation.sourceGeneration,
      });
      return Promise.resolve({ outcome: 'APPLIED' });
    }
    const conversation = operation.conversation;
    if (conversation === null) {
      throw new DataLifecycleStateCorrupt();
    }
    const deletion = {
      ...conversation,
      deletionGeneration: operation.deletionGeneration,
      sourceGeneration: operation.sourceGeneration,
    };
    this.turns.markDeleted(deletion);
    this.inbox.applyTombstone(deletion);
    return Promise.resolve({ outcome: 'APPLIED' });
  }
}
