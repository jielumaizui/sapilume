/**
 * Directory binding contract (P2-01C): the SourceEvidence owner binds one
 * canonical directory root per binding, freezes one ScanCut per scan request
 * and reconciles the observed tree against the prior known entries. The
 * per-entry receipt lives on the se_directory_entries row itself.
 */

export const DIRECTORY_RECONCILIATION_OUTCOMES = [
  'UNCHANGED',
  'NEW_COMMITTED',
  'CHANGED_COMMITTED',
  'MOVED_COMMITTED',
  'MISSING_OBSERVED',
  'TERMINAL_UNSUPPORTED',
  'BLOCKING_GAP',
] as const;
export type DirectoryReconciliationOutcome = (typeof DIRECTORY_RECONCILIATION_OUTCOMES)[number];

export type DirectoryEntryIdentityQuality = 'STABLE' | 'PATH_SCOPED' | 'UNAVAILABLE';
export const DIRECTORY_ENTRY_IDENTITY_QUALITIES: readonly DirectoryEntryIdentityQuality[] = ['STABLE', 'PATH_SCOPED', 'UNAVAILABLE'];

export interface DirectoryBindingRecord {
  readonly bindingId: string;
  readonly userId: string;
  readonly rootPath: string;
  readonly rootDev: string | null;
  readonly rootIno: string | null;
  readonly smbRootIdentity?: string;
  readonly state: 'ACTIVE' | 'SUSPENDED' | 'RETIRED';
  readonly scanGeneration: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export const DIRECTORY_BINDING_PAGE_SIZE = 100;

export interface DirectoryBindingCursor {
  readonly stateRank: 0 | 1 | 2;
  readonly createdAtMs: number;
  readonly bindingId: string;
}

export interface DirectoryBindingPage {
  readonly bindings: readonly DirectoryBindingRecord[];
  readonly nextCursor: DirectoryBindingCursor | null;
}

export interface DirectoryEntryRecord {
  readonly bindingId: string;
  readonly relativePath: string;
  readonly identityQuality: DirectoryEntryIdentityQuality;
  readonly entryDev: string | null;
  readonly entryIno: string | null;
  readonly smbObjectWitness?: string | null;
  readonly byteLength: number | null;
  readonly mtimeNs: string | null;
  readonly contentSha256: string | null;
  readonly sourceId: string | null;
  readonly lastOutcome: DirectoryReconciliationOutcome | null;
  readonly lastScanGeneration: number;
  readonly updatedAtMs: number;
}

export interface DirectoryEntryPageRecord extends DirectoryEntryRecord {
  readonly rowId: string;
}

export interface DirectoryEntryCursor {
  readonly scanGeneration: number;
  readonly rowId: string;
}

export interface DirectoryEntryPage {
  readonly cursorState: 'CURRENT' | 'STALE_RESTARTED';
  readonly entries: readonly DirectoryEntryPageRecord[];
  readonly nextCursor: DirectoryEntryCursor | null;
}

/** Scan-only projection: the entry plus an ACTIVE Source generation, if any. */
export interface DirectoryReconcileEntry extends DirectoryEntryRecord {
  readonly activeSourceGeneration: number | null;
}

export type DirectoryScanOperationState = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'COMPLETED_WITH_GAPS' | 'REVOKED' | 'FAILED';

export interface DirectoryScanCounts {
  readonly new: number;
  readonly changed: number;
  readonly moved: number;
  readonly missing: number;
  readonly unsupported: number;
  readonly gap: number;
}

export interface DirectoryScanOperationRecord {
  readonly operationId: string;
  readonly bindingId: string;
  readonly scanGeneration: number;
  readonly state: DirectoryScanOperationState;
  readonly claimToken: string | null;
  readonly leaseUntilMs: number | null;
  readonly attemptCount: number;
  readonly nextRetryAtMs: number | null;
  readonly rootDev: string | null;
  readonly rootIno: string | null;
  readonly authorizationGeneration: number;
  readonly parserFingerprint: string;
  readonly deadlineAtMs: number;
  readonly counts: DirectoryScanCounts;
  readonly lastErrorCode: string | null;
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface DirectoryScanClaim {
  readonly operationId: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly deadlineAtMs: number;
}

/** The durable DIRECTORY_SYNC eligibility question, scoped to one exact binding. */
export interface DirectorySyncEligibilityPort {
  check(input: { userId: string; bindingId: string }): {
    readonly eligible: boolean;
    readonly generation: number;
  };
}

/** The existing Source deletion chain, driven for one MISSING_OBSERVED entry. */
export interface DirectorySourceDeletionPort {
  deleteMissingSource(input: { sourceId: string; expectedSourceGeneration: number }): void;
}

/** The owner-side two-phase FILE commit seam the reconcile loop reuses. */
export interface DirectoryFileCommitPort {
  prepareFile(command: import('./source-evidence-contract.js').IngestFileCommand): Promise<import('./source-evidence-contract.js').PreparedFileIngestion>;
  commitFile(prepared: import('./source-evidence-contract.js').PreparedFileIngestion): import('./source-evidence-contract.js').SourceFileImportCommit;
  /** The current effective file.max_size_mib as bytes. */
  fileMaxSizeBytes(): number;
}

export type DirectoryFileReadResult =
  | { readonly kind: 'STABLE'; readonly bytes: Buffer }
  | { readonly kind: 'ENTRY_DRIFT' }
  | { readonly kind: 'UNREADABLE' }
  | { readonly kind: 'DEADLINE' };

/** Reads one enumerated file through an fd-bound identity and content-stability ScanCut fence. */
export interface DirectoryFileReadPort {
  read(input: {
    readonly absolutePath: string;
    readonly parent: import('../../platform/directory-scan.js').DirectoryScanHandle;
    readonly leaf: string;
    readonly dev: string;
    readonly ino: string;
    readonly byteLength: number;
    /** Effective file limit frozen by this scan before any body allocation. */
    readonly maxBytes: number;
    readonly mtimeNs: string;
    readonly ctimeNs: string;
    readonly deadlineAtMs: number;
    readonly signal: AbortSignal;
  }): Promise<DirectoryFileReadResult>;
}

export type DirectoryRootReadResult = { readonly kind: 'DIRECTORY'; readonly dev: string; readonly ino: string } | { readonly kind: 'UNAVAILABLE' };

export interface DirectoryRootReadPort {
  read(rootPath: string): Promise<DirectoryRootReadResult>;
}

export interface DirectoryRetryPolicy {
  readonly maxAttempts: number;
  delayMs(attempt: number, operationId: string): number;
}

/** The ports the directory owner needs from composition (attach-time wiring). */
export interface DirectorySyncPorts {
  readonly eligibility: DirectorySyncEligibilityPort;
  readonly deletion: DirectorySourceDeletionPort;
  readonly fileRead: DirectoryFileReadPort;
  readonly rootRead: DirectoryRootReadPort;
  readonly retryPolicy: DirectoryRetryPolicy;
  readonly claimLeaseMs: number;
}

export class DirectoryBindingUnknown extends Error {
  readonly code = 'DIRECTORY_BINDING_UNKNOWN';
  constructor(readonly bindingId: string) {
    super(`No directory binding with id ${bindingId}`);
    this.name = 'DirectoryBindingUnknown';
  }
}

export class DirectoryBindingInvalid extends Error {
  readonly code = 'DIRECTORY_BINDING_INVALID';
  constructor(detail: string) {
    super(`The directory root cannot be bound: ${detail}`);
    this.name = 'DirectoryBindingInvalid';
  }
}

export class DirectoryBindingSuspended extends Error {
  readonly code = 'DIRECTORY_BINDING_SUSPENDED';
  constructor(readonly bindingId: string) {
    super(`Directory binding ${bindingId} is not ACTIVE`);
    this.name = 'DirectoryBindingSuspended';
  }
}

/** No granted, current DIRECTORY_SYNC grant covers this exact binding. */
export class DirectorySyncNotAuthorized extends Error {
  readonly code = 'DIRECTORY_SYNC_NOT_AUTHORIZED';
  constructor(readonly bindingId: string) {
    super(`Directory binding ${bindingId} has no covering DIRECTORY_SYNC grant`);
    this.name = 'DirectorySyncNotAuthorized';
  }
}

export const DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE = 'DIRECTORY_ROOT_UNAVAILABLE';
export const DIRECTORY_SCAN_ERROR_DEADLINE = 'DIRECTORY_SCAN_DEADLINE_EXCEEDED';
export const DIRECTORY_SCAN_ERROR_ENUMERATION = 'DIRECTORY_ENUMERATION_FAILED';
export const DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT = 'DIRECTORY_PARSER_FINGERPRINT_DRIFT';
export const DIRECTORY_SCAN_ERROR_ENTRY_DRIFT = 'DIRECTORY_ENTRY_CHANGED_MID_SCAN';

/**
 * Read-only bounded preview of one candidate root (P2-01C Part 2): the facts
 * the authorization flow shows before any binding, grant or scan exists.
 * Counting stops at a bounded entry budget and reports `truncated` honestly.
 */
export interface DirectoryBindingPreview {
  readonly rootPath: string;
  readonly rootDev: string | null;
  readonly rootIno: string | null;
  readonly existingBindingId: string | null;
  readonly totalFiles: number;
  readonly totalDirectories: number;
  readonly supportedFiles: number;
  readonly unsupportedFiles: number;
  readonly oversizeFiles: number;
  readonly unreadableDirectories: number;
  readonly truncated: boolean;
}
