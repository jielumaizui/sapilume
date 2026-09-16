import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SourceIngestion } from '../application/source-ingestion.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';

export function buildSourceIngestion(input: {
  readonly database: SqliteDatabase;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly cognition: () => Cognition;
}): SourceIngestion {
  const { database, sourceEvidence, dataLifecycle } = input;
  return new SourceIngestion(sourceEvidence, {
    transact: <T>(operation: () => T): T => database.transaction(operation),
    grantFileImportUse: ({ userId, operationId }) =>
      dataLifecycle.grantUse({
        useKind: 'NEW_FILE_IMPORT',
        userId,
        scope: exactDataUseScope({ operation: operationId }),
      }),
    enqueueDistillation: (request) => input.cognition().enqueueFileDistillation(request),
    readDistillationTerminalResult: (operationId) => input.cognition().distillationTerminalResult(operationId),
  });
}
