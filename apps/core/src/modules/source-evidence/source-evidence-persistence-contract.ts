import type {
  EvidenceContentJoin,
  EvidenceRecord,
  EvidenceSpanJoin,
  EvidenceSpanRecord,
  FileImportReceipt,
  ConnectorEventIdentity,
  SourceConnectorAcceptanceInput,
  SourceConnectorInboxClaim,
  SourceConnectorInboxRecord,
  SourceConnectorTurnRecord,
  SourceConnectorFailureSummary,
  SourceKind,
  SourceRecord,
  SourceRevisionRecord,
} from './source-evidence-contract.js';

export interface ConnectorTurnSourceFacts {
  readonly connectorTurnId: string;
  readonly acceptanceSeq: number;
  readonly stopCycle: number | null;
  readonly sourceRevisionId: string | null;
}

/** SourceEvidence persistence seam; implementations may only access se_* tables. */
export interface SourceEvidenceRepository {
  transact<T>(operation: () => T): T;
  findSourceByStableOrigin(input: {
    userId: string;
    sourceKind: SourceKind;
    stableOriginKey: Buffer;
  }): SourceRecord | null;
  findSourceById(sourceId: string): SourceRecord | null;
  insertSource(input: {
    userId: string;
    sourceKind: SourceKind;
    stableOriginKey: Buffer;
    originAgentId: string | null;
    connectorInstallationId: string | null;
    nativeSessionId: string | null;
  }): SourceRecord;
  upsertSourceOrganization(input: {
    sourceId: string;
    displayName: string | null;
    observedPathHint: string | null;
  }): void;

  findConnectorTurn(connectorTurnId: string): ConnectorTurnSourceFacts | null;
  findConnectorTurnByIdentity(identity: ConnectorEventIdentity): SourceConnectorTurnRecord | null;
  findConnectorInboxByIdentity(identity: ConnectorEventIdentity): SourceConnectorInboxRecord | null;
  insertConnectorAcceptance(input: SourceConnectorAcceptanceInput): SourceConnectorInboxRecord;
  getConnectorInbox(inboxId: string): SourceConnectorInboxRecord | null;
  connectorInboxPendingVolume(): { rows: number; payloadBytes: number };
  hasEarlierConnectorInboxEvent(inboxId: string): boolean;
  claimDueConnectorInbox(nowMs: number, limit: number, leaseMs: number): SourceConnectorInboxClaim[];
  claimConnectorInbox(inboxId: string, leaseMs: number): SourceConnectorInboxClaim | null;
  renewConnectorInboxClaim(inboxId: string, claimToken: string, leaseUntilMs: number): boolean;
  releaseConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    restoreStatus: 'accepted' | 'retry_wait',
  ): void;
  completeConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    sourceRevisionId: string,
  ): void;
  discardConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void;
  retryConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    dueAtMs: number,
    errorCode: string,
  ): void;
  failConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void;
  recoverExpiredConnectorInboxClaims(nowMs: number): number;
  purgeTerminalConnectorInbox(beforeMs: number, limit: number): number;
  connectorInboxFailureSummary(): SourceConnectorFailureSummary | null;
  bindConnectorTurnRevision(connectorTurnId: string, sourceRevisionId: string, committedAtMs: number): boolean;

  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null;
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
    contentId: string | null;
    cwdHint: string | null;
    nativeTurnId: string | null;
    permissionGeneration: number;
    deletionGenerationObserved: number;
    occurredAtMs: number | null;
    capturedAtMs: number | null;
    committedAtMs: number;
  }): SourceRevisionRecord;

  insertContentObject(sha256: string, payload: Buffer): string;
  readContentObject(contentId: string): { sha256: string; payload: Buffer } | null;
  removeSourceContent(sourceId: string, removedAtMs: number): void;

  insertEvidence(input: {
    sourceRevisionId: string;
    role: EvidenceRecord['role'];
    fragmentOrdinal: number;
    agentRegistrationId: string | null;
    createdAtMs: number;
  }): EvidenceRecord;
  findEvidenceByRevision(sourceRevisionId: string): EvidenceRecord | null;
  insertEvidenceSpan(input: {
    evidenceId: string;
    startUtf8Byte: number;
    endUtf8Byte: number;
    quoteSha256: string;
    lineStart: number | null;
    lineEnd: number | null;
    createdAtMs: number;
  }): EvidenceSpanRecord;
  findSpansByEvidence(evidenceId: string): EvidenceSpanRecord[];
  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[];
  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[];
  findLatestSpanJoinByRole(role: 'AGENT_GENERATED'): EvidenceSpanJoin | null;
  findEvidenceJoinsContainingText(quote: string): EvidenceContentJoin[];

  findImportByRequestId(importRequestId: string): FileImportReceipt | null;
  insertImportReceipt(input: {
    importRequestId: string;
    userId: string;
    sourceId: string;
    fileOriginId: string;
    mode: import('./source-evidence-contract.js').ImportFileMode;
    originalSha256: string;
    canonicalSha256: string;
    distillationOperationId: string | null;
    createdAtMs: number;
  }): FileImportReceipt;
  bindImportDistillationOperation(importRequestId: string, operationId: string): boolean;
  bindImportDistillationTerminalResult(
    importRequestId: string,
    operationId: string,
    terminalResult: string,
    completedAtMs: number,
  ): boolean;

  markSourceDeletePending(sourceId: string, expectedGeneration: number): boolean;
  markSourceContentRemoved(sourceId: string, expectedGeneration: number): boolean;
  listSourceRevisionIds(sourceId: string): readonly string[];
}

export type ExactQuoteResolution =
  | { readonly outcome: 'UNIQUE'; readonly span: import('./source-evidence-contract.js').EvidenceSpanView }
  | { readonly outcome: 'AMBIGUOUS' }
  | { readonly outcome: 'NOT_FOUND' };
