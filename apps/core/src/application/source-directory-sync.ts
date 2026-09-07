import { exactDataUseScope, type DataUseGrant } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { DirectoryBindingPreview, DirectoryBindingRecord, DirectoryScanOperationRecord } from '../modules/source-evidence/source-directory-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';

/**
 * Application seam for directory sync (P2-01C). Authorization is orchestrated
 * here, never inside the owner: binding a root and granting the exact-binding
 * DIRECTORY_SYNC use commit in one cross-owner transaction; the HTTP consent
 * flow sits on this seam. The Module stays the only owner of se_* state.
 */
export class SourceDirectorySyncService {
  constructor(
    private readonly dependencies: {
      readonly transact: <T>(operation: () => T) => T;
      readonly dataLifecycle: DataLifecycle;
      readonly sourceEvidence: SourceEvidence;
    },
  ) {}

  /** Read-only bounded preview; never creates a binding, grant or scan. */
  previewDirectoryBinding(input: { readonly userId: string; readonly rootPath: string; readonly signal?: AbortSignal }): Promise<DirectoryBindingPreview> {
    return this.dependencies.sourceEvidence.directorySync.previewDirectoryBinding(input);
  }

  /** Binds the canonical root and grants DIRECTORY_SYNC scoped to that exact binding. */
  authorizeAndBindDirectory(input: { readonly userId: string; readonly rootPath: string }): {
    binding: DirectoryBindingRecord;
    grant: DataUseGrant;
  } {
    return this.dependencies.transact(() => {
      const binding = this.dependencies.sourceEvidence.directorySync.bindDirectory(input);
      const grant = this.dependencies.dataLifecycle.grantUse({
        useKind: 'DIRECTORY_SYNC',
        userId: input.userId,
        scope: exactDataUseScope({ binding: binding.bindingId }),
      });
      return { binding, grant };
    });
  }

  /**
   * The confirmed consent command: grant + binding + the first frozen-ScanCut
   * scan request commit in one cross-owner transaction. Repeating it with the
   * same root replays the existing binding, grant and active scan.
   */
  authorizeBindAndScan(input: { readonly userId: string; readonly rootPath: string }): {
    binding: DirectoryBindingRecord;
    grant: DataUseGrant;
    scan: DirectoryScanOperationRecord;
  } {
    return this.dependencies.transact(() => {
      const { binding, grant } = this.authorizeAndBindDirectory(input);
      const scan = this.dependencies.sourceEvidence.directorySync.requestDirectoryScan({
        bindingId: binding.bindingId,
      });
      return { binding, grant, scan };
    });
  }

  /** Requests one frozen-ScanCut scan; the owner validates authorization again. */
  requestDirectoryScan(input: { readonly bindingId: string }): DirectoryScanOperationRecord {
    return this.dependencies.sourceEvidence.directorySync.requestDirectoryScan(input);
  }

  /** Retires a binding; the owner drains ACTIVE Sources through the deletion chain. */
  retireDirectoryBinding(input: { readonly bindingId: string }): DirectoryBindingRecord {
    return this.dependencies.sourceEvidence.directorySync.retireDirectoryBinding(input);
  }
}
