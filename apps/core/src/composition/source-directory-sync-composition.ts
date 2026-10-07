import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import { SourceDirectorySyncService } from '../application/source-directory-sync.js';
import { config } from '../config.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DirectoryFileReadPort } from '../modules/source-evidence/source-directory-contract.js';
import { readDirectoryRootAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { BoundedRetryPolicy } from '../support/durable-work/bounded-retry-policy.js';

export function buildSourceDirectorySync(input: {
  readonly database: SqliteDatabase;
  readonly fileRead: DirectoryFileReadPort;
  readonly dataLifecycle: DataLifecycle;
  readonly sourceEvidence: SourceEvidence;
  readonly sourceDeletionCommands: SourceDeletionCommandCoordinator;
  readonly retryPolicy: BoundedRetryPolicy;
}): SourceDirectorySyncService {
  const { database, dataLifecycle, sourceEvidence, sourceDeletionCommands, retryPolicy } = input;
  const service = new SourceDirectorySyncService({
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle,
    sourceEvidence,
  });
  sourceEvidence.directorySync.attach({
    eligibility: {
      check: (request) => {
        const eligibility = dataLifecycle.checkEligibility({
          useKind: 'DIRECTORY_SYNC',
          userId: request.userId,
          scope: exactDataUseScope({ binding: request.bindingId }),
        });
        return { eligible: eligibility.eligible, generation: eligibility.generation };
      },
    },
    deletion: { deleteMissingSource: (request) => sourceDeletionCommands.request(request) },
    fileRead: input.fileRead,
    rootRead: { read: (rootPath) => readDirectoryRootAtCut(rootPath) },
    retryPolicy,
    claimLeaseMs: config.ownerWorkClaimLeaseMs.value,
  });
  return service;
}
