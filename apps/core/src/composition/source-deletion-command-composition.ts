import { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import type { ExternalSearchAuthorizationCommand } from '../application/external-search-authorization-command.js';
import type { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import type { ExternalEvidenceSearchCommand } from '../application/external-evidence-search-command.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';

type Owners = Omit<ConstructorParameters<typeof SourceDeletionCommandCoordinator>[0], 'transact' | 'afterSourceCutChanged'>;

export function createSourceDeletionCommands(
  database: SqliteDatabase,
  owners: Owners,
  authorization: ExternalSearchAuthorizationCommand,
  plans: SqliteCognitionExternalEvidencePlanStore,
  search: Pick<ExternalEvidenceSearchCommand, 'settleInvalidated'>,
): SourceDeletionCommandCoordinator {
  return new SourceDeletionCommandCoordinator({
    ...owners,
    transact: <T>(operation: () => T): T => database.transaction(operation),
    afterSourceCutChanged: (sourceId) => {
      authorization.invalidateForDeletedApprovalSource(sourceId);
      plans.invalidateForDeletedSource(sourceId, Date.now());
      search.settleInvalidated(Date.now());
      plans.reconcileDelivered(Date.now());
    },
  });
}
