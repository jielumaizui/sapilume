import type { SqliteConnectorInboxRepository } from '../../adapters/sqlite/connector-inbox-repository.js';
import type {
  LegacySourceDeletion,
  SourceDeletion,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import type { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';

/**
 * Deletion boundary for connector-owned transient state. Live deletion and
 * restore projection share this exact owner path; restore never reproduces
 * its SQL in a helper.
 */
export class ConnectorCaptureLifecycle {
  readonly participantName = 'connector-capture';

  constructor(
    private readonly inbox: SqliteConnectorInboxRepository,
    private readonly turns: ConnectorTurns,
  ) {}

  propagateSourceDeletion(input: SourceDeletion): void {
    this.turns.markDeleted(input);
    this.inbox.applyTombstone(input);
  }

  propagateLegacySourceDeletion(input: LegacySourceDeletion): void {
    this.inbox.applyLegacyTombstone(input);
  }
}
