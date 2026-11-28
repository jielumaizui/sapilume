import type {
  ConversationHistoryRangeRecord,
  ConversationHistoryStreamRecord,
  HistoryImportOperationRecord,
  HistoryImportPreviewRecord,
} from './source-conversation-history-contract.js';
import type {
  DirectoryBindingRecord,
  DirectoryEntryRecord,
  DirectoryScanClaim,
  DirectoryScanCounts,
  DirectoryScanOperationRecord,
} from './source-directory-contract.js';
import type {
  ConnectorEventIdentity,
  EvidenceRecord,
  EvidenceSpanJoin,
  EvidenceSpanRecord,
  FileImportReceipt,
  SourceConnectorAcceptanceInput,
  SourceConnectorFailureSummary,
  SourceConnectorInboxClaim,
  SourceConnectorInboxRecord,
  SourceConnectorTurnRecord,
  SourceFolderRecord,
  SourceKind,
  SourceOrganizationRecord,
  SourceRecord,
  SourceRevisionRecord,
} from './source-evidence-contract.js';
import type { SourceHookConversationCut } from './source-hook-conversation-cut-contract.js';

export interface ConnectorTurnSourceFacts extends ConnectorEventIdentity {
  readonly captureSourceId: string;
  readonly payloadSha256: string;
  readonly connectorTurnId: string;
  readonly acceptanceSeq: number | null;
  readonly stopCycle: number | null;
  readonly origin: import('./source-evidence-contract.js').ConversationOrigin;
  readonly sourceRevisionId: string | null;
}

export interface ConnectorLiveTurnFacts extends ConnectorTurnSourceFacts {
  readonly liveObservationSeq: number | null;
  readonly liveObservationHasGap: boolean | null;
}

/** Exact accepted event plus only the Source identity needed for idempotent acceptance. */
export type ConversationSourceIdentity = Pick<
  SourceRecord,
  'sourceId' | 'userId' | 'sourceKind' | 'originAgentId' | 'connectorInstallationId' | 'nativeSessionId'
>;

export interface ConnectorTurnWithCaptureIdentity {
  readonly turn: SourceConnectorTurnRecord;
  readonly captureSourceIdentity: ConversationSourceIdentity | null;
}

export interface HistoryImportClaim {
  readonly operationId: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly deadlineAtMs: number;
}

export interface SourceContentObjectMetadata {
  readonly contentId: string;
  readonly sha256: string;
  readonly byteLength: number;
}

/** History stream/range/operation/preview persistence seam; se_conversation_history_* and se_history_import_* only. */
export interface SourceHistoryRepository {
  findHistoryStream(historyStreamId: string): ConversationHistoryStreamRecord | null;
  findHistoryStreamByIdentity(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    surfaceId: string;
    nativeSessionId: string;
  }): ConversationHistoryStreamRecord | null;
  listHistoryStreams(userId: string): ConversationHistoryStreamRecord[];
  listHistoryStreamsPage(input: {
    userId: string;
    agentRegistrationId: string | null;
    afterCreatedAtMs: number | null;
    afterHistoryStreamId: string | null;
    limit: number;
  }): ConversationHistoryStreamRecord[];
  insertHistoryStream(record: ConversationHistoryStreamRecord): void;
  replaceEmptyHistoryStreamReader(input: { historyStreamId: string; readerId: string; previousVersion: number; nextVersion: number; nowMs: number }): boolean;
  updateHistoryStreamDiscovery(input: {
    historyStreamId: string;
    cursorJson: string | null;
    state: ConversationHistoryStreamRecord['state'];
    nowMs: number;
  }): void;
  restartHistoryStreamDiscovery(historyStreamId: string, nowMs: number): void;
  listHistoryRanges(historyStreamId: string): ConversationHistoryRangeRecord[];
  findHistoryRangesByNativeKeys(input: { historyStreamId: string; nativeRangeKeys: readonly string[] }): ConversationHistoryRangeRecord[];
  nextHistoryRangeSequence(historyStreamId: string): number;
  listHistoryRangesPage(input: { historyStreamId: string; afterRangeSeq: number | null; limit: number }): ConversationHistoryRangeRecord[];
  countHistoryRanges(historyStreamId: string): number;
  /** Terminally failed import operations, oldest first; the failure projection reads these. */
  listFailedHistoryImportOperations(): HistoryImportOperationRecord[];
  insertHistoryRange(record: ConversationHistoryRangeRecord): void;
  observeExistingHistoryRange(input: {
    historyRangeId: string;
    expectedPriorGeneration: number;
    discoveryGeneration: number;
    contentSha256: string | null;
    contentByteLength: number;
    nowMs: number;
  }): boolean;
  countHistoryRangesNotObserved(historyStreamId: string, discoveryGeneration: number): number;
  /** Binds importable ranges to one operation (and releases the COMPRESSED gate); CAS count. */
  bindHistoryRangesToOperation(input: { operationId: string; historyRangeIds: readonly string[]; releaseConfirmationGate: boolean; nowMs: number }): number;
  completeHistoryRange(historyRangeId: string, importedEventCount: number, nowMs: number): void;
  /**
   * Releases this operation's unimported ranges back to their pre-binding
   * state: ORIGINAL ranges return to PENDING, COMPRESSED ranges return behind
   * the AWAITING_CONFIRMATION gate. IMPORTED ranges keep the binding.
   */
  releaseHistoryImportOperationRanges(operationId: string, nowMs: number): number;
  listHistoryImportOperationRanges(operationId: string): ConversationHistoryRangeRecord[];
  insertHistoryImportOperation(record: HistoryImportOperationRecord): void;
  findHistoryImportOperation(operationId: string): HistoryImportOperationRecord | null;
  claimDueHistoryImportOperations(nowMs: number, limit: number, leaseMs: number): HistoryImportClaim[];
  claimedHistoryImportOperation(claimToken: string): HistoryImportOperationRecord | null;
  renewHistoryImportClaim(claimToken: string, leaseUntilMs: number, nowMs: number): boolean;
  beginHistoryImportExecution(operationId: string, nowMs: number): void;
  completeHistoryImportOperation(
    claimToken: string,
    input: {
      state: 'COMPLETED' | 'REVOKED';
      importedEventCount: number;
      lastErrorCode: string | null;
      finishedAtMs: number;
    },
  ): void;
  failHistoryImportClaim(
    claimToken: string,
    input: {
      errorCode: string;
      importedEventCount: number;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void;
  recoverExpiredHistoryImportClaims(nowMs: number): number;
  insertHistoryImportPreview(record: HistoryImportPreviewRecord): void;
  findHistoryImportPreview(previewId: string): HistoryImportPreviewRecord | null;
  findHistoryImportPreviewByRequest(userId: string, requestId: string): HistoryImportPreviewRecord | null;
  /** CAS ACTIVE → CONFIRMED bound to the created import operation. */
  confirmHistoryImportPreview(previewId: string, operationId: string, nowMs: number): boolean;
  expireHistoryImportPreviews(nowMs: number, limit: number): number;
}

/** Content-free parse facts of one source representation. */
export interface SourceRepresentationRecord {
  readonly sourceRevisionId: string;
  readonly parserId: string;
  readonly parserVersion: number;
  readonly inputByteLength: number;
  readonly inputSha256: string;
  readonly outputContentObjectId: string;
  readonly outputSha256: string;
  readonly warnings: readonly string[];
  readonly createdAtMs: number;
}

export interface ExternalSearchResultForWebCommit {
  readonly operationId: string;
  readonly userId: string;
  readonly resultId: string;
  readonly canonicalUrl: string;
  readonly publishedAtMs: number | null;
  readonly provenanceGroupKey: string;
  readonly fetchState: 'NOT_ATTEMPTED' | 'FETCHED' | 'REJECTED' | 'FAILED';
}

export interface WebSourceReceipt {
  readonly operationId: string;
  readonly resultId: string;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly sourceGeneration: number;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
  readonly canonicalUrl: string;
  readonly contentSha256: string;
  readonly provenanceGroupKey: string;
  readonly retrievedAtMs: number;
  readonly publishedAtMs: number | null;
  readonly author: string | null;
  readonly publisher: string | null;
  readonly licensingClass: 'DECLARED_CC0';
  readonly retentionClass: 'EXCERPT';
  readonly expiresAtMs: number;
}

/** Read attribution never grants portable material a live receipt or permission. */
export interface WebSourceReadMetadata {
  readonly provenance: 'LIVE_RECEIPT' | 'PORTABLE_UNTRUSTED';
  readonly sourceRevisionId: string;
  readonly contentId: string;
  readonly canonicalUrl: string;
  readonly contentSha256: string;
  readonly retrievedAtMs: number;
  readonly publishedAtMs: number | null;
  readonly author: string | null;
  readonly publisher: string | null;
  readonly licensingClass: 'DECLARED_CC0' | null;
  readonly retentionClass: 'EXCERPT';
  readonly expiresAtMs: number;
}

export interface ExactQuoteIndexClaim {
  readonly receiptId: string;
  readonly evidenceId: string;
  readonly sourceRevisionId: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly nextUtf8ByteOffset: number;
  readonly nextChunkOrdinal: number;
  readonly attemptCount: number;
}

export type ExactQuoteIndexReadiness = 'CURRENT' | 'UPDATING' | 'FAILED';

export interface SourceSpanCursor {
  readonly revisionSeq: number;
  readonly fragmentOrdinal: number;
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
  readonly evidenceSpanId: string;
}

export interface ExactQuoteCandidate {
  readonly evidenceId: string;
  readonly sourceId: string;
  readonly content: { readonly sha256: string; readonly payload: Buffer };
}

export interface SourceExactQuoteIndexRepository {
  recordWork(input: { evidenceId: string; sourceRevisionId: string; createdAtMs: number }): void;
  readiness(): ExactQuoteIndexReadiness;
  claimDue(nowMs: number, limit: number, leaseMs: number): ExactQuoteIndexClaim[];
  findClaimed(receiptId: string): ExactQuoteIndexClaim | null;
  renewClaim(receiptId: string, claimToken: string, leaseUntilMs: number): boolean;
  readContent(claim: ExactQuoteIndexClaim): Buffer | null;
  indexSmallDueBatch(input: { anchor: ExactQuoteIndexClaim; nowMs: number; receiptLimit: number; payloadByteLimit: number; contentByteLimit: number }): boolean;
  appendChunks(claim: ExactQuoteIndexClaim, chunks: readonly string[], nextUtf8ByteOffset: number, finalChunk: boolean): boolean;
  completeClaim(claim: ExactQuoteIndexClaim): void;
  retryClaim(claim: ExactQuoteIndexClaim, errorCode: string, dueAtMs: number): void;
  failClaim(claim: ExactQuoteIndexClaim, errorCode: string): void;
  recoverExpiredClaims(nowMs: number): number;
  rebuildFailed(nowMs: number): number;
  findCandidates(quote: string): ExactQuoteCandidate[];
}

/** SourceEvidence-owned directory binding and scan persistence seam. */
export interface SourceDirectoryRepository {
  findDirectoryBinding(bindingId: string): DirectoryBindingRecord | null;
  findDirectoryBindingByRoot(userId: string, rootPath: string): DirectoryBindingRecord | null;
  listDirectoryBindingsPage(input: {
    userId: string;
    after: import('./source-directory-contract.js').DirectoryBindingCursor | null;
    limit: number;
  }): DirectoryBindingRecord[];
  countDirectoryEntries(bindingId: string): number;
  countDirectoryActiveSources(bindingId: string): number;
  insertDirectoryBinding(record: DirectoryBindingRecord): void;
  bindDirectorySmbIdentity(bindingId: string, identity: string): boolean;
  updateDirectoryBindingState(bindingId: string, state: DirectoryBindingRecord['state'], nowMs: number): void;
  bumpDirectoryScanGeneration(bindingId: string, scanGeneration: number, nowMs: number): boolean;
  listDirectoryEntries(bindingId: string): DirectoryEntryRecord[];
  findDirectoryEntryRelativePath(input: { bindingId: string; rowId: string }): string | null;
  listDirectoryEntriesPage(input: {
    bindingId: string;
    afterRelativePath: string | null;
    limit: number;
  }): import('./source-directory-contract.js').DirectoryEntryPageRecord[];
  listDirectoryReconcileEntriesPage(input: {
    bindingId: string;
    afterRelativePath: string | null;
    limit: number;
  }): import('./source-directory-contract.js').DirectoryReconcileEntry[];
  upsertDirectoryEntry(entry: DirectoryEntryRecord): void;
  deleteDirectoryEntry(bindingId: string, relativePath: string): void;
  insertDirectoryScanOperation(operation: DirectoryScanOperationRecord): void;
  findActiveDirectoryScan(bindingId: string): DirectoryScanOperationRecord | null;
  findDirectoryScanOperation(operationId: string): DirectoryScanOperationRecord | null;
  latestDirectoryScanOperation(bindingId: string): DirectoryScanOperationRecord | null;
  claimDueDirectoryScans(nowMs: number, limit: number, leaseMs: number): DirectoryScanClaim[];
  claimedDirectoryScan(claimToken: string): DirectoryScanOperationRecord | null;
  isDirectoryScanClaimCurrent(operationId: string, claimToken: string): boolean;
  renewDirectoryScanClaim(claimToken: string, leaseUntilMs: number, nowMs: number): boolean;
  beginDirectoryScanExecution(operationId: string, nowMs: number): void;
  completeDirectoryScan(
    claimToken: string,
    input: {
      state: 'COMPLETED' | 'COMPLETED_WITH_GAPS' | 'REVOKED';
      counts: DirectoryScanCounts;
      lastErrorCode: string | null;
      finishedAtMs: number;
    },
  ): void;
  failDirectoryScanClaim(
    claimToken: string,
    input: {
      errorCode: string;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void;
  recoverExpiredDirectoryScanClaims(nowMs: number): number;
}

export type UserCommandTypedKind =
  | 'PLAIN'
  | 'TASK_OUTCOME_V1'
  | 'PAIRED_COMPARISON_V1'
  | 'ACCEPTABILITY_V1'
  | 'NUDGE_FEEDBACK_V1'
  | 'CONTROLLED_CONTEXT_INPUT'
  | 'COGNITION_CORRECTION_V1'
  | 'JUDGMENT_STANDARD_COMMAND_V1'
  | 'JUDGMENT_REVIEW_ANSWER_V1'
  | 'EXTERNAL_SEARCH_APPROVAL_V1'
  | 'EXTERNAL_SEARCH_REQUEST_V1'
  | 'PROBLEM_GOAL_V1'
  | 'PROBLEM_OBSERVATION_V1'
  | 'PROBLEM_OUTCOME_V1'
  | 'PROBLEM_ASSOCIATION_V1';

/** SourceEvidence persistence seam, including its projection watermark and change receipt integration. */
export interface SourceEvidenceRepository extends SourceDirectoryRepository, SourceHistoryRepository {
  readonly exactQuoteIndex: SourceExactQuoteIndexRepository;
  transact<T>(operation: () => T): T;
  readEvolutionFeedbackHeaders(
    afterAcceptedSeq: number,
    limit: number,
  ): readonly {
    readonly acceptedSeq: number;
    readonly commandId: string;
    readonly typedKind: UserCommandTypedKind;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly createdAtMs: number;
  }[];
  readEvolutionFeedbackHeader(commandId: string): {
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
  } | null;
  readEvolutionFeedbackBody(commandId: string): Buffer | null;
  readEvolutionCorrectionBody(commandId: string): Buffer | null;
  readPairedJudgmentBody(sourceRevisionId: string): Buffer | null;
  readAcceptabilityJudgmentBody(sourceRevisionId: string): Buffer | null;
  readNudgeFeedbackBody(sourceRevisionId: string): Buffer | null;
  findUserCommandReceipt(commandId: string): {
    readonly commandId: string;
    readonly feedbackId: string | null;
    readonly typedKind: UserCommandTypedKind;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly commandFingerprint: string | null;
  } | null;
  insertUserCommandReceipt(input: {
    readonly commandId: string;
    readonly feedbackId: string | null;
    readonly typedKind: UserCommandTypedKind;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly commandFingerprint: string;
    readonly originRunId: string | null;
    readonly createdAtMs: number;
  }): void;
  userCommandOriginRunId(sourceId: string, sourceRevisionId: string): string | null;
  findSourceByStableOrigin(input: { userId: string; sourceKind: Exclude<SourceKind, 'AGENT_CONVERSATION'>; stableOriginKey: Buffer }): SourceRecord | null;
  findSourceById(sourceId: string): SourceRecord | null;
  insertSource(input: {
    sourceId?: string;
    conversationCaptureGeneration: number;
    userId: string;
    sourceKind: SourceKind;
    stableOriginKey: Buffer;
    originAgentId: string | null;
    connectorInstallationId: string | null;
    nativeSessionId: string | null;
    organization: {
      displayName: string | null;
      observedPathHint: string | null;
    };
  }): SourceRecord;
  findSourceOrganization(sourceId: string): SourceOrganizationRecord | null;
  saveSourceOrganization(input: {
    sourceId: string;
    displayName: string | null;
    folderId: string | null;
    observedPathHint: string | null;
    expectedOrganizationRevision: number;
  }): SourceOrganizationRecord | null;
  findSourceFolder(folderId: string): SourceFolderRecord | null;
  listSourceFolders(): SourceFolderRecord[];
  insertSourceFolder(input: { parentFolderId: string | null; displayName: string; createdAtMs: number }): SourceFolderRecord;
  updateSourceFolder(input: {
    folderId: string;
    parentFolderId: string | null;
    displayName: string;
    expectedFolderRevision: number;
    updatedAtMs: number;
  }): SourceFolderRecord | null;
  deleteSourceFolder(input: {
    folderId: string;
    expectedFolderRevision: number;
    parentFolderId: string | null;
    updatedAtMs: number;
  }): SourceFolderRecord[] | null;

  findConnectorTurn(connectorTurnId: string): ConnectorTurnSourceFacts | null;
  findConnectorTurnForRevision(sourceRevisionId: string): ConnectorTurnSourceFacts | null;
  findConnectorTurnByIdentity(identity: ConnectorEventIdentity): ConnectorTurnWithCaptureIdentity | null;
  isOriginalHistoryTurn(turn: SourceConnectorTurnRecord): boolean;
  noteConnectorLiveObservation(connectorTurnId: string, capturedAtMs: number, hasGap: boolean): void;
  connectorLiveWindow(captureSourceId: string, beforeSeq: number): readonly ConnectorLiveTurnFacts[];
  connectorLiveTurn(connectorTurnId: string): ConnectorLiveTurnFacts | null;
  hasUnknownConnectorLiveOrderSince(captureSourceId: string, lowerSeq: number): boolean;
  freezeConnectorHookCut(cut: SourceHookConversationCut): void;
  readConnectorHookCut(connectorTurnId: string): SourceHookConversationCut | null | undefined;
  findConnectorInboxByIdentity(identity: ConnectorEventIdentity): SourceConnectorInboxRecord | null;
  findConversationHead(
    input: import('./source-evidence-contract.js').ConversationCaptureIdentity,
  ): { generation: number; activeSourceId: string | null } | null;
  findConnectorTurnFamily(identity: Omit<ConnectorEventIdentity, 'eventKind'>): readonly ConnectorTurnSourceFacts[];
  ensureConversationSource(input: import('./source-evidence-contract.js').ConversationCaptureIdentity): SourceRecord;
  insertConnectorAcceptance(input: SourceConnectorAcceptanceInput, captureSourceId: string): SourceConnectorInboxRecord;
  getConnectorInbox(inboxId: string): SourceConnectorInboxRecord | null;
  connectorInboxPendingVolume(): { rows: number; payloadBytes: number };
  hasEarlierConnectorInboxEvent(inboxId: string): boolean;
  claimDueConnectorInbox(nowMs: number, limit: number, leaseMs: number): SourceConnectorInboxClaim[];
  claimConnectorInbox(inboxId: string, leaseMs: number): SourceConnectorInboxClaim | null;
  renewConnectorInboxClaim(inboxId: string, claimToken: string, leaseUntilMs: number): boolean;
  releaseConnectorInboxClaim(inboxId: string, claimToken: string, restoreStatus: 'accepted' | 'retry_wait'): void;
  completeConnectorInboxClaim(inboxId: string, claimToken: string, sourceRevisionId: string): void;
  discardConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void;
  retryConnectorInboxClaim(inboxId: string, claimToken: string, dueAtMs: number, errorCode: string): void;
  failConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void;
  recoverExpiredConnectorInboxClaims(nowMs: number): number;
  purgeTerminalConnectorInbox(beforeMs: number, limit: number): number;
  connectorInboxFailureSummary(): SourceConnectorFailureSummary | null;
  bindConnectorTurnRevision(connectorTurnId: string, sourceRevisionId: string, committedAtMs: number): boolean;

  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null;
  isSourceRevisionAvailable(sourceId: string, sourceRevisionId: string): boolean;
  findLatestRevision(sourceId: string): SourceRevisionRecord | null;
  findRevisionsInSeqRange(sourceId: string, minRevisionSeq: number, maxRevisionSeq: number): SourceRevisionRecord[];
  findRevisionsAfter(sourceId: string, afterRevisionSeq: number, limit: number): SourceRevisionRecord[];
  findStreamRevisionsAfter(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): Array<SourceRevisionRecord & { acceptanceSeq: number; stopCycle: number | null }>;
  findStreamOrderGap(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): { sourceRevisionId: string; sourceId: string } | null;
  findLatestStreamRevision(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): (SourceRevisionRecord & { acceptanceSeq: number; stopCycle: number | null }) | null;
  insertRevision(input: {
    sourceId: string;
    parentSourceRevisionId: string | null;
    revisionSeq: number;
    revisionKind: SourceRevisionRecord['revisionKind'];
    completeness: SourceRevisionRecord['completeness'];
    origin: SourceRevisionRecord['origin'];
    contentId: string | null;
    cwdHint: string | null;
    nativeTurnId: string | null;
    portableOriginId?: string | null;
    permissionGeneration: number;
    deletionGenerationObserved: number;
    occurredAtMs: number | null;
    capturedAtMs: number | null;
    committedAtMs: number;
  }): SourceRevisionRecord;

  insertContentObject(sha256: string, payload: Buffer): string;
  readContentObjectMetadata(contentIds: readonly string[]): SourceContentObjectMetadata[];
  readContentObject(contentId: string): { sha256: string; payload: Buffer } | null;
  readContentQuotes(
    contentId: string,
    ranges: readonly number[],
  ): {
    sha256: string;
    payload: { readBytes: number; quotes: Buffer[] };
  } | null;
  readContentObjectIdentity(contentId: string): { sha256: string; byteLength: number } | null;
  removeSourceContent(sourceId: string, removedAtMs: number): void;

  insertEvidence(input: {
    sourceRevisionId: string;
    role: EvidenceRecord['role'];
    fragmentOrdinal: number;
    agentRegistrationId: string | null;
    createdAtMs: number;
  }): EvidenceRecord;
  findEvidenceByRevision(sourceRevisionId: string): EvidenceRecord | null;
  insertEvidenceSpans(
    inputs: readonly {
      evidenceId: string;
      startUtf8Byte: number;
      endUtf8Byte: number;
      quoteSha256: string;
      lineStart: number | null;
      lineEnd: number | null;
      createdAtMs: number;
    }[],
  ): EvidenceSpanRecord[];
  findSpansByEvidence(evidenceId: string): EvidenceSpanRecord[];
  findSpanJoinAt(input: { evidenceId: string; startUtf8Byte: number; endUtf8Byte: number; quoteSha256: string }): EvidenceSpanJoin | null;
  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[];
  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[];
  findSpanJoinsForSource(input: { sourceId: string; after: SourceSpanCursor | null; limit: number }): EvidenceSpanJoin[];
  countSpansForSource(sourceId: string): number;
  findImportByRequestId(importRequestId: string): FileImportReceipt | null;
  findFileUpdateProvenance(sourceId: string): {
    fileOriginId: string;
    revisionOrigin: 'LIVE' | 'PORTABLE_RESTORE';
    portableOriginId: string | null;
  } | null;
  insertImportReceipt(input: {
    importRequestId: string;
    userId: string;
    sourceId: string;
    sourceRevisionId: string;
    expectedSourceRevisionId: string | null;
    evidenceId: string;
    primaryEvidenceSpanId: string;
    fileOriginId: string;
    mode: import('./source-evidence-contract.js').ImportFileMode;
    originalSha256: string;
    canonicalSha256: string;
    distillationOperationId: string | null;
    createdAtMs: number;
  }): FileImportReceipt;
  bindImportDistillationOperation(importRequestId: string, operationId: string): boolean;
  bindImportDistillationTerminalResult(importRequestId: string, operationId: string, terminalResult: string, completedAtMs: number): boolean;
  insertSourceRepresentation(input: {
    sourceRevisionId: string;
    parserId: string;
    parserVersion: number;
    inputByteLength: number;
    inputSha256: string;
    outputContentObjectId: string;
    outputSha256: string;
    warnings: readonly string[];
    createdAtMs: number;
  }): void;
  findSourceRepresentation(sourceRevisionId: string): SourceRepresentationRecord | null;
  findExternalSearchResultForWebCommit(resultId: string): ExternalSearchResultForWebCommit | null;
  findWebSourceReceiptByResultId(resultId: string): WebSourceReceipt | null;
  findWebSourceReceiptBySourceId(sourceId: string, nowMs: number): WebSourceReceipt | null;
  findWebSourceReceiptsByOperation(operationId: string): readonly WebSourceReceipt[];
  expiredWebSourceTargets(nowMs: number, limit: number): readonly { sourceId: string; sourceGeneration: number }[];
  findWebSourceReadMetadata(sourceId: string, nowMs: number, sourceRevisionId: string | null): WebSourceReadMetadata | null;
  insertWebSourceReceipt(input: {
    operationId: string;
    resultId: string;
    sourceId: string;
    sourceRevisionId: string;
    evidenceSpanId: string;
    canonicalUrl: string;
    retrievedAtMs: number;
    publishedAtMs: number | null;
    author: string | null;
    publisher: string | null;
    contentSha256: string;
    licensingClass: 'DECLARED_CC0';
    expiresAtMs: number;
    provenanceGroupKey: string;
  }): WebSourceReceipt;
  insertSpanNativeLocators(
    inputs: readonly {
      evidenceSpanId: string;
      locatorJson: string;
      createdAtMs: number;
    }[],
  ): void;
  findSpanNativeLocator(evidenceSpanId: string): string | null;
  /**
   * The synchronous Source owner mutation watermark (P2-01E export cut):
   * every owner write reserves it in the same commit, so an export preview
   * cut that names it detects any later Source change as drift.
   */
  sourceMutationWatermark(): number;

  capabilityOutputAvailable(sourceId: string): boolean;
  capabilityOutputInputRefs(sourceId: string): readonly { sourceId: string; sourceRevisionId: string; evidenceSpanId: string }[];
  capabilityOutputsDependingOn(sourceId: string, limit: number): readonly { sourceId: string; sourceGeneration: number }[];
  markSourceDeletePending(sourceId: string, expectedGeneration: number): boolean;
  markSourceContentRemoved(sourceId: string, expectedGeneration: number): boolean;
  listSourceRevisionIds(sourceId: string): readonly string[];
}

export type ExactQuoteResolution =
  | { readonly outcome: 'UNIQUE'; readonly span: import('./source-evidence-contract.js').EvidenceSpanView }
  | { readonly outcome: 'AMBIGUOUS' }
  | { readonly outcome: 'NOT_FOUND' };
