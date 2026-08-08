import type {
  EvidenceContentJoin,
  EvidenceRecord,
  EvidenceSpanJoin,
  EvidenceSpanRecord,
  EvidenceSpanView,
  FileImportTransformCode,
  FileSourceRecord,
  ImportOperationRecord,
  SourceRecord,
  SourceRevisionRecord,
} from './source-evidence-contract.js';

/** Minimal deletion barrier for a manual import replay; never contains file bytes. */
export interface DeletedFileImportRequestRecord {
  readonly importRequestId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly originalSha256: string;
}

/** SourceEvidence persistence seam; implementations may only mutate se_* state. */
export interface SourceEvidenceRepository {
  transact<T>(operation: () => T): T;
  findConversationSource(sourceKey: string): SourceRecord | null;
  findSourceById(sourceId: string): SourceRecord | null;
  findImportByRequestId(importRequestId: string): ImportOperationRecord | null;
  findDeletedFileImportRequest(importRequestId: string): DeletedFileImportRequestRecord | null;
  findFileSource(sourceId: string): FileSourceRecord | null;
  /** Inserts the MANUAL_FILE source, its import operation and file facts. */
  insertManualFileSource(input: {
    sourceKey: string;
    projectId: string;
    importOperationId: string;
    importRequestId: string;
    permissionId: string;
    mode: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL';
    userId: string;
    originalSha256: string;
    originalByteLength: number;
    canonicalSha256: string;
    canonicalByteLength: number;
    transformCode: FileImportTransformCode;
  }): SourceRecord;
  insertConversationSource(input: {
    sourceKey: string;
    turnId: string | null;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string | null;
    projectId: string | null;
    projectStatus: 'RESOLVED' | 'LEGACY_PROJECT_UNRESOLVED';
    sourceGeneration: number;
  }): SourceRecord;
  hasUserFragment(sourceId: string): boolean;
  /** Any Stop revision exists for the turn (completeness is a durable fact). */
  sourceHasStopRevision(sourceId: string): boolean;
  /** Stream-window read (F1-06): one stream's revisions after the cursor. */
  findStreamRevisionsAfter(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    projectId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): SourceRevisionRecord[];
  /** The stream's latest revision, regardless of any coverage cursor. */
  findLatestStreamRevision(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    projectId: string;
  }): SourceRevisionRecord | null;
  findRevisionByIdentity(eventIdentityKey: string): SourceRevisionRecord | null;
  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null;
  findStopRevisionByCycle(sourceId: string, stopCycle: number): SourceRevisionRecord | null;
  findLatestRevision(sourceId: string): SourceRevisionRecord | null;
  findRevisionsInSeqRange(
    sourceId: string,
    minRevisionSeq: number,
    maxRevisionSeq: number,
  ): SourceRevisionRecord[];
  findRevisionsAfter(
    sourceId: string,
    afterRevisionSeq: number,
    limit: number,
  ): SourceRevisionRecord[];
  findContentObjectByHash(sha256: string): { contentId: string } | null;
  insertContentObject(sha256: string, payload: string): string;
  readContentObject(contentId: string): { sha256: string; payload: string } | null;
  insertRevision(input: {
    sourceId: string;
    parentSourceRevisionId: string | null;
    revisionSeq: number;
    projectId: string | null;
    revisionKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' | 'MANUAL_FILE_IMPORTED';
    turnId: string | null;
    eventIdentityKey: string;
    acceptanceSeq: number;
    nativeTurnId: string | null;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
    agentSessionGeneration: number | null;
    permissionGeneration: number | null;
    deletionGenerationObserved: number | null;
    occurredAtMs: number | null;
    capturedAtMs: number | null;
    receivedAtMs: number;
  }): SourceRevisionRecord;
  insertEvidence(input: {
    sourceRevisionId: string;
    role: 'USER' | 'AGENT_GENERATED' | 'DOCUMENT';
    fragmentOrdinal: number;
    projectId: string | null;
    agentRegistrationId: string | null;
  }): EvidenceRecord;
  findEvidenceByRevision(sourceRevisionId: string): EvidenceRecord | null;
  insertEvidenceSpan(input: {
    evidenceId: string;
    startUtf8Byte: number;
    endUtf8Byte: number;
    quoteSha256: string;
    lineStart: number | null;
    lineEnd: number | null;
  }): EvidenceSpanRecord;
  findSpansByEvidence(evidenceId: string): EvidenceSpanRecord[];
  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[];
  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[];
  /** The acceptance-latest span join of one role inside one Project (F1-06). */
  findLatestSpanJoinByRole(projectId: string, role: 'AGENT_GENERATED'): EvidenceSpanJoin | null;
  /**
   * Exact-quote resolution prefilter (F1-05): at most two Evidence rows in
   * the Project whose content contains the quote text — zero, one or "more
   * than one" is all the caller needs to decide NOT_FOUND/UNIQUE/AMBIGUOUS.
   * Byte-level verification happens in the owner, never in SQL.
   */
  findEvidenceJoinsContainingText(projectId: string, quote: string): EvidenceContentJoin[];
  /** Retains only a deleted manual import's idempotency barrier before its Source is erased. */
  recordDeletedFileImportRequestsForSource(input: {
    sourceId: string;
    deletionGeneration: number;
    deletedAtMs: number;
  }): void;
  /** Hard-deletes sources of one lineage key and their revisions/content up to a generation. */
  deleteSourcesByKeyUpToGeneration(sourceKey: string, maxSourceGeneration: number): void;
  /** Hard-deletes one canonical SOURCE_ID (manual files have no conversation key). */
  deleteSourceByIdUpToGeneration(sourceId: string, maxSourceGeneration: number): void;
  /** Id-only dependency read for Cognition's delete re-evaluation. */
  listSourceRevisionIds(sourceId: string): readonly string[];
  /** Restore-only deletion of turn-less rows migrated from the pre-ConnectorTurn schema. */
  deleteLegacySourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void;
}

export type CommittedEventReplay =
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'match'; readonly stopCycle: number | null };

/** The three honest outcomes of an exact-quote target resolution. */
export type ExactQuoteResolution =
  | { readonly outcome: 'UNIQUE'; readonly span: EvidenceSpanView }
  | { readonly outcome: 'AMBIGUOUS' }
  | { readonly outcome: 'NOT_FOUND' };
