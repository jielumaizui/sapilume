import {
  ConfigurationValueInvalid,
  type ConfigurationStore,
} from '../../application/configuration-store.js';
import {
  CaptureConversationCommandSchema,
  EvidenceReadRequestSchema,
  FILE_MAX_SIZE_MIB_DEFAULT,
  FILE_MAX_SIZE_MIB_KEY,
  FILE_MAX_SIZE_MIB_MAX,
  FILE_MAX_SIZE_MIB_MIN,
  IngestFileCommandSchema,
  type CaptureConversationCommand,
  type ConnectorEventIdentity,
  type ConversationStreamWindow,
  type ConversationStreamWindowTurn,
  type DeletionBarrierPort,
  type EvidenceBundle,
  type EvidenceReadRequest,
  type EvidenceSpanJoin,
  type EvidenceSpanView,
  type FileDistillationWindow,
  type FileImportReceipt,
  type IngestFileCommand,
  type SourceCommitResult,
  type SourceConnectorAcceptance,
  type SourceConnectorAcceptanceInput,
  type SourceConnectorInboxClaim,
  type SourceConnectorInboxRecord,
  type SourceConnectorTurnRecord,
  type SourceConnectorFailureSummary,
  type SourceDistillationContext,
  type SourceFileImportCommit,
  type SourceRecord,
  type SourceRevisionRecord,
  type StreamWindowRevision,
} from './source-evidence-contract.js';
import type {
  ExactQuoteResolution,
  SourceEvidenceRepository,
} from './source-evidence-persistence-contract.js';
import { bindFileImportTerminalResult } from './source-file-import-receipt.js';
import {
  ConfigurationStoreMissing,
  SourceEvidenceCaptureBackpressure,
  SourceEvidenceEventConflict,
  SourceEvidenceReadInvalid,
  SourceEvidenceSequenceInvalid,
  SourceEvidenceStateCorrupt,
  SourceEvidenceTurnDeleted,
  SourceFileImportConflict,
  SourceFileImportDeleted,
  paragraphBoundaries,
  sourceDigest as digest,
  stableOriginKey as originKey,
} from './source-evidence-values.js';

export interface FileMaxSizeMiBView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export interface SourceDeletionIdentity {
  readonly sourceId: string;
  readonly sourceGeneration: number;
}


/** Canonical Source, revision, content and exact-span owner for the global runtime. */
export class SourceEvidence {
  readonly participantName = 'SOURCE_CONTENT';
  readonly participantId = 'source-evidence';

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
    private readonly configurationStore: ConfigurationStore | null = null,
  ) {}

  transact<T>(operation: () => T): T {
    return this.repository.transact(operation);
  }

  fileMaxSizeMiB(): FileMaxSizeMiBView {
    const saved = this.requireConfigurationStore().readValue(FILE_MAX_SIZE_MIB_KEY);
    if (saved === null) {
      return { savedValue: null, effectiveValue: FILE_MAX_SIZE_MIB_DEFAULT, revision: 0, updatedAtMs: null };
    }
    const value: unknown = JSON.parse(saved.valueJson);
    if (value !== null && !Number.isInteger(value)) throw new SourceEvidenceStateCorrupt();
    return {
      savedValue: value as number | null,
      effectiveValue: (value as number | null) ?? FILE_MAX_SIZE_MIB_DEFAULT,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  currentFileMaxSizeMiB(): number {
    return this.fileMaxSizeMiB().effectiveValue;
  }

  configureFileMaxSizeMiB(valueMiB: number, expectedRevision: number): number {
    if (!Number.isInteger(valueMiB) || valueMiB < FILE_MAX_SIZE_MIB_MIN || valueMiB > FILE_MAX_SIZE_MIB_MAX) {
      throw new ConfigurationValueInvalid(
        FILE_MAX_SIZE_MIB_KEY,
        `integer ${FILE_MAX_SIZE_MIB_MIN}-${FILE_MAX_SIZE_MIB_MAX} required`,
      );
    }
    return this.requireConfigurationStore().saveValue({
      key: FILE_MAX_SIZE_MIB_KEY,
      valueJson: JSON.stringify(valueMiB),
      expectedRevision,
      applyMode: 'HOT',
    });
  }

  transactConfiguration<T>(operation: () => T): T {
    return this.requireConfigurationStore().transact(operation);
  }

  recordRejectedFileMaxSizeRevision(
    expectedRevision: number,
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT',
  ): void {
    this.requireConfigurationStore().recordRejectedRevision({
      key: FILE_MAX_SIZE_MIB_KEY,
      expectedRevision,
      applyMode: 'HOT',
      reasonCode,
    });
  }

  fileMaxSizeRevisionHistory() {
    return this.requireConfigurationStore().listRevisions(FILE_MAX_SIZE_MIB_KEY);
  }

  resetFileMaxSizeMiB(expectedRevision: number): number {
    return this.requireConfigurationStore().resetValue({
      key: FILE_MAX_SIZE_MIB_KEY,
      expectedRevision,
      applyMode: 'HOT',
    });
  }

  acceptConnectorEvent(
    input: SourceConnectorAcceptanceInput,
    limits: { readonly maxPendingEvents: number; readonly maxPendingPayloadBytes: number },
  ): SourceConnectorAcceptance {
    const payload = Buffer.from(input.payload, 'utf8');
    if (`sha256:${digest(payload)}` !== input.payloadSha256) throw new SourceEvidenceEventConflict();
    if (
      !Number.isSafeInteger(input.agentSessionGeneration) || input.agentSessionGeneration < 1 ||
      !Number.isSafeInteger(input.permissionGeneration) || input.permissionGeneration < 0 ||
      !Number.isSafeInteger(input.deletionGenerationObserved) || input.deletionGenerationObserved < 0 ||
      !Number.isSafeInteger(input.capturedAtMs) || input.capturedAtMs < 0 ||
      (input.eventKind === 'USER_PROMPT_SUBMITTED'
        ? input.stopCycle !== null || input.stopHookActive !== null
        : input.stopCycle === null || input.stopCycle < 1 || input.stopHookActive === null)
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    return this.repository.transact(() => {
      const existing = this.repository.findConnectorTurnByIdentity(input);
      if (existing !== null) {
        if (existing.payloadSha256 !== input.payloadSha256) throw new SourceEvidenceEventConflict();
        return {
          outcome: 'NO_CHANGE_IDEMPOTENT',
          inboxId: existing.inboxId,
          connectorTurnId: existing.connectorTurnId,
          stopCycle: existing.stopCycle,
        };
      }
      const volume = this.repository.connectorInboxPendingVolume();
      if (
        volume.rows >= limits.maxPendingEvents ||
        volume.payloadBytes + payload.byteLength > limits.maxPendingPayloadBytes
      ) {
        throw new SourceEvidenceCaptureBackpressure();
      }
      const accepted = this.repository.insertConnectorAcceptance(input);
      return {
        outcome: 'ACCEPTED',
        inboxId: accepted.inboxId,
        connectorTurnId: accepted.connectorTurnId,
        stopCycle: accepted.stopCycle,
      };
    });
  }

  connectorInbox(inboxId: string): SourceConnectorInboxRecord | null {
    return this.repository.getConnectorInbox(inboxId);
  }

  findConnectorEvent(
    identity: ConnectorEventIdentity,
  ): SourceConnectorTurnRecord | null {
    return this.repository.findConnectorTurnByIdentity(identity);
  }

  hasEarlierConnectorInboxEvent(inboxId: string): boolean {
    return this.repository.hasEarlierConnectorInboxEvent(inboxId);
  }

  claimDueConnectorInbox(nowMs: number, limit: number, leaseMs: number): SourceConnectorInboxClaim[] {
    return this.repository.transact(() =>
      this.repository.claimDueConnectorInbox(nowMs, limit, leaseMs));
  }

  claimConnectorInbox(inboxId: string, leaseMs: number): SourceConnectorInboxClaim | null {
    return this.repository.transact(() => this.repository.claimConnectorInbox(inboxId, leaseMs));
  }

  renewConnectorInboxClaim(inboxId: string, claimToken: string, leaseUntilMs: number): boolean {
    return this.repository.renewConnectorInboxClaim(inboxId, claimToken, leaseUntilMs);
  }

  releaseConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    restoreStatus: 'accepted' | 'retry_wait',
  ): void {
    this.repository.releaseConnectorInboxClaim(inboxId, claimToken, restoreStatus);
  }

  completeConnectorInboxClaim(inboxId: string, claimToken: string, sourceRevisionId: string): void {
    this.repository.completeConnectorInboxClaim(inboxId, claimToken, sourceRevisionId);
  }

  discardConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void {
    this.repository.discardConnectorInboxClaim(inboxId, claimToken, errorCode);
  }

  retryConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    dueAtMs: number,
    errorCode: string,
  ): void {
    this.repository.retryConnectorInboxClaim(inboxId, claimToken, dueAtMs, errorCode);
  }

  failConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void {
    this.repository.failConnectorInboxClaim(inboxId, claimToken, errorCode);
  }

  recoverExpiredConnectorInboxClaims(nowMs: number): number {
    return this.repository.recoverExpiredConnectorInboxClaims(nowMs);
  }

  purgeTerminalConnectorInbox(beforeMs: number, limit: number): number {
    return this.repository.purgeTerminalConnectorInbox(beforeMs, limit);
  }

  connectorInboxFailureSummary(): SourceConnectorFailureSummary | null {
    return this.repository.connectorInboxFailureSummary();
  }

  findConversationSourceId(input: {
    userId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): string | null {
    return this.repository.findSourceByStableOrigin({
      userId: input.userId,
      sourceKind: 'AGENT_CONVERSATION',
      stableOriginKey: originKey('AGENT_CONVERSATION', [
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.nativeSessionId,
      ]),
    })?.sourceId ?? null;
  }

  captureConversation(rawCommand: CaptureConversationCommand): SourceCommitResult {
    const input = CaptureConversationCommandSchema.parse(rawCommand);
    const payload = Buffer.from(input.payload, 'utf8');
    if (`sha256:${digest(payload)}` !== input.payloadSha256) throw new SourceEvidenceEventConflict();

    return this.repository.transact(() => {
      const turn = this.repository.findConnectorTurn(input.connectorTurnId);
      if (turn === null) throw new SourceEvidenceSequenceInvalid('unknown connector turn');
      if (turn.sourceRevisionId !== null) {
        return this.replayConversation(turn.sourceRevisionId, input.payloadSha256);
      }

      const stableOriginKey = originKey('AGENT_CONVERSATION', [
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.nativeSessionId,
      ]);
      const source =
        this.repository.findSourceByStableOrigin({
          userId: input.userId,
          sourceKind: 'AGENT_CONVERSATION',
          stableOriginKey,
        }) ??
        this.repository.insertSource({
          userId: input.userId,
          sourceKind: 'AGENT_CONVERSATION',
          stableOriginKey,
          originAgentId: input.agentRegistrationId,
          connectorInstallationId: input.connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
        });
      if (source.lifecycleState !== 'ACTIVE') throw new SourceEvidenceTurnDeleted();

      const latest = this.repository.findLatestRevision(source.sourceId);
      const contentId = this.repository.insertContentObject(input.payloadSha256, payload);
      const committedAtMs = Date.now();
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: latest?.sourceRevisionId ?? null,
        revisionSeq: (latest?.revisionSeq ?? 0) + 1,
        revisionKind: input.eventKind,
        completeness: 'COMPLETE',
        contentId,
        cwdHint: input.cwdHint,
        nativeTurnId: input.nativeTurnId,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        occurredAtMs: input.occurredAtMs,
        capturedAtMs: input.capturedAtMs,
        committedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: input.eventKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'AGENT_GENERATED',
        fragmentOrdinal: 0,
        agentRegistrationId: input.agentRegistrationId,
        createdAtMs: committedAtMs,
      });
      const span = this.repository.insertEvidenceSpan({
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: payload.byteLength,
        quoteSha256: digest(payload),
        lineStart: 1,
        lineEnd: input.payload.split('\n').length,
        createdAtMs: committedAtMs,
      });
      if (!this.repository.bindConnectorTurnRevision(input.connectorTurnId, revision.sourceRevisionId, committedAtMs)) {
        throw new SourceEvidenceEventConflict();
      }
      return {
        outcome: 'COMMITTED',
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        sourceGeneration: source.sourceGeneration,
      };
    });
  }

  ingestFile(rawCommand: IngestFileCommand): SourceFileImportCommit {
    const input = IngestFileCommandSchema.parse(rawCommand);
    const canonical = Buffer.from(input.canonicalText, 'utf8');
    if (`sha256:${digest(canonical)}` !== input.canonicalSha256) throw new SourceFileImportConflict();

    return this.repository.transact(() => {
      const existing = this.repository.findImportByRequestId(input.importRequestId);
      if (existing !== null) return this.replayFileImport(existing, input);

      const stableOriginKey = originKey('FILE', [input.fileOriginId]);
      if (
        this.repository.findSourceByStableOrigin({
          userId: input.userId,
          sourceKind: 'FILE',
          stableOriginKey,
        }) !== null
      ) {
        throw new SourceFileImportConflict();
      }
      const source = this.repository.insertSource({
        userId: input.userId,
        sourceKind: 'FILE',
        stableOriginKey,
        originAgentId: null,
        connectorInstallationId: null,
        nativeSessionId: null,
      });
      this.repository.upsertSourceOrganization({
        sourceId: source.sourceId,
        displayName: input.displayName,
        observedPathHint: null,
      });
      const contentId = this.repository.insertContentObject(input.canonicalSha256, canonical);
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: null,
        revisionSeq: 1,
        revisionKind: 'FILE_IMPORTED',
        completeness: 'COMPLETE',
        contentId,
        cwdHint: null,
        nativeTurnId: null,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: 0,
        occurredAtMs: null,
        capturedAtMs: input.receivedAtMs,
        committedAtMs: input.receivedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: 'DOCUMENT',
        fragmentOrdinal: 0,
        agentRegistrationId: null,
        createdAtMs: input.receivedAtMs,
      });
      let firstSpanId: string | null = null;
      for (const boundary of paragraphBoundaries(input.canonicalText, canonical)) {
        const span = this.repository.insertEvidenceSpan({
          evidenceId: evidence.evidenceId,
          startUtf8Byte: boundary.startByte,
          endUtf8Byte: boundary.endByte,
          quoteSha256: digest(canonical.subarray(boundary.startByte, boundary.endByte)),
          lineStart: boundary.lineStart,
          lineEnd: boundary.lineEnd,
          createdAtMs: input.receivedAtMs,
        });
        firstSpanId ??= span.evidenceSpanId;
      }
      if (firstSpanId === null) {
        throw new SourceEvidenceSequenceInvalid('empty files cannot create EvidenceSpan');
      }
      this.repository.insertImportReceipt({
        importRequestId: input.importRequestId,
        userId: input.userId,
        sourceId: source.sourceId,
        fileOriginId: input.fileOriginId,
        mode: input.mode,
        originalSha256: input.originalSha256,
        canonicalSha256: input.canonicalSha256,
        distillationOperationId: null,
        createdAtMs: input.receivedAtMs,
      });
      return {
        outcome: 'COMMITTED',
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: firstSpanId,
        distillationOperationId: null,
      };
    });
  }

  findImportByRequestId(importRequestId: string): FileImportReceipt | null {
    return this.repository.findImportByRequestId(importRequestId);
  }

  bindImportDistillationOperation(importRequestId: string, operationId: string): void {
    const current = this.repository.findImportByRequestId(importRequestId);
    if (current === null) throw new SourceEvidenceStateCorrupt();
    if (current.distillationOperationId === operationId) return;
    if (current.distillationOperationId !== null) throw new SourceFileImportConflict();
    if (!this.repository.bindImportDistillationOperation(importRequestId, operationId)) {
      throw new SourceEvidenceStateCorrupt();
    }
  }

  bindImportDistillationTerminalResult(
    importRequestId: string,
    operationId: string,
    terminalResult: string,
  ): void {
    bindFileImportTerminalResult(this.repository, importRequestId, operationId, terminalResult);
  }

  inspectSource(sourceId: string, focusEvidenceSpanId?: string): {
    source: SourceRecord;
    revisions: readonly SourceRevisionRecord[];
    spans: readonly EvidenceSpanView[];
    focusEvidenceSpanId: string | null;
  } | null {
    const source = this.repository.findSourceById(sourceId);
    if (source === null) return null;
    const revisionIds = this.repository.listSourceRevisionIds(sourceId);
    const spans = this.views(this.repository.findSpanJoinsByRevisionIds(revisionIds));
    return {
      source,
      revisions: revisionIds
        .map((revisionId) => this.repository.findRevisionById(revisionId))
        .filter((revision): revision is SourceRevisionRecord => revision !== null),
      spans,
      focusEvidenceSpanId:
        focusEvidenceSpanId !== undefined && spans.some((span) => span.evidenceSpanId === focusEvidenceSpanId)
          ? focusEvidenceSpanId
          : null,
    };
  }

  read(rawRequest: EvidenceReadRequest): EvidenceBundle {
    const request = EvidenceReadRequestSchema.parse(rawRequest);
    let joins: EvidenceSpanJoin[];
    if (request.mode === 'EXACT_SPANS') {
      joins = this.repository.findSpanJoinsByIds(request.evidenceSpanIds);
    } else if (request.mode === 'AROUND_REVISION') {
      const anchor = this.repository.findRevisionById(request.sourceRevisionId);
      if (anchor === null) return { spans: [] };
      joins = this.repository.findSpanJoinsByRevisionIds(
        this.repository
          .findRevisionsInSeqRange(
            anchor.sourceId,
            Math.max(1, anchor.revisionSeq - request.window),
            anchor.revisionSeq + request.window,
          )
          .map((revision) => revision.sourceRevisionId),
      );
    } else {
      joins = this.repository.findSpanJoinsByRevisionIds(
        this.repository
          .findRevisionsAfter(request.sourceId, request.afterRevisionSeq, request.limit)
          .map((revision) => revision.sourceRevisionId),
      );
    }
    return { spans: this.views(joins) };
  }

  readConversationStreamWindow(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): ConversationStreamWindow {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new SourceEvidenceReadInvalid('stream window limit must be positive');
    }
    const revisions = this.repository.findStreamRevisionsAfter(input);
    const groups = new Map<string, ConversationStreamWindowTurn>();
    for (const revision of revisions) {
      const key = revision.nativeTurnId ?? revision.sourceRevisionId;
      const streamRevision: StreamWindowRevision = {
        sourceRevisionId: revision.sourceRevisionId,
        sourceId: revision.sourceId,
        revisionKind: revision.revisionKind,
        acceptanceSeq: revision.acceptanceSeq,
        spans: this.read({
          mode: 'EXACT_SPANS',
          purpose: 'AUTOMATIC_COVERAGE',
          evidenceSpanIds: this.repository
            .findSpanJoinsByRevisionIds([revision.sourceRevisionId])
            .map((span) => span.evidenceSpanId),
        }).spans,
      };
      const current = groups.get(key);
      groups.set(key, {
        sourceId: revision.sourceId,
        complete: (current?.complete ?? false) || revision.revisionKind === 'ASSISTANT_STOP_OBSERVED',
        firstAcceptanceSeq: current?.firstAcceptanceSeq ?? revision.acceptanceSeq,
        lastAcceptanceSeq: revision.acceptanceSeq,
        revisions: [...(current?.revisions ?? []), streamRevision],
      });
    }
    const latest = this.repository.findLatestStreamRevision(input);
    return {
      turns: [...groups.values()],
      latestRevision:
        latest === null
          ? null
          : {
              sourceRevisionId: latest.sourceRevisionId,
              acceptanceSeq: latest.acceptanceSeq,
              kind: latest.revisionKind,
            },
    };
  }

  readFileDistillationWindow(sourceRevisionId: string): FileDistillationWindow | null {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    if (revision?.revisionKind !== 'FILE_IMPORTED' || revision.contentId === null) return null;
    const content = this.repository.readContentObject(revision.contentId);
    if (content === null) return null;
    return {
      sourceRevisionId,
      sourceId: revision.sourceId,
      canonicalByteLength: content.payload.byteLength,
      spans: this.views(this.repository.findSpanJoinsByRevisionIds([sourceRevisionId])),
    };
  }

  ensureParagraphSpans(sourceRevisionId: string): EvidenceSpanView[] {
    return this.repository.transact(() => {
      const revision = this.repository.findRevisionById(sourceRevisionId);
      const evidence = revision === null ? null : this.repository.findEvidenceByRevision(sourceRevisionId);
      const content = revision?.contentId === null || revision?.contentId === undefined
        ? null
        : this.repository.readContentObject(revision.contentId);
      if (revision === null || evidence === null || content === null) return [];
      const existing = new Map<string, import('./source-evidence-contract.js').EvidenceSpanRecord>(
        this.repository.findSpansByEvidence(evidence.evidenceId)
          .map((span) => [`${span.startUtf8Byte}:${span.endUtf8Byte}`, span] as const),
      );
      const text = content.payload.toString('utf8');
      for (const boundary of paragraphBoundaries(text, content.payload)) {
        const key = `${boundary.startByte}:${boundary.endByte}`;
        if (existing.has(key)) continue;
        const bytes = content.payload.subarray(boundary.startByte, boundary.endByte);
        existing.set(key, this.repository.insertEvidenceSpan({
          evidenceId: evidence.evidenceId,
          startUtf8Byte: boundary.startByte,
          endUtf8Byte: boundary.endByte,
          quoteSha256: digest(bytes),
          lineStart: boundary.lineStart,
          lineEnd: boundary.lineEnd,
          createdAtMs: Date.now(),
        }));
      }
      const spanIds = [...existing.values()]
        .sort((left, right) =>
          left.startUtf8Byte - right.startUtf8Byte || left.endUtf8Byte - right.endUtf8Byte)
        .map((span) => span.evidenceSpanId);
      return this.views(this.repository.findSpanJoinsByIds(spanIds));
    });
  }

  distillationSubjectForRevision(sourceRevisionId: string): SourceDistillationContext | null {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    if (revision === null) return null;
    const source = this.repository.findSourceById(revision.sourceId);
    if (source === null || source.lifecycleState !== 'ACTIVE') return null;
    if (source.sourceKind === 'FILE') return { sourceKind: 'FILE', acceptanceSeq: revision.revisionSeq };
    if (
      source.sourceKind !== 'AGENT_CONVERSATION' ||
      source.originAgentId === null ||
      source.connectorInstallationId === null ||
      source.nativeSessionId === null
    ) return null;
    return {
      sourceKind: 'AGENT_CONVERSATION',
      agentRegistrationId: source.originAgentId,
      connectorInstallationId: source.connectorInstallationId,
      nativeSessionId: source.nativeSessionId,
      acceptanceSeq: revision.revisionSeq,
    };
  }

  resolveExactQuote(input: { quote: string }): ExactQuoteResolution {
    if (input.quote.length === 0) throw new SourceEvidenceReadInvalid('exact quote is empty');
    const matches = this.repository.findEvidenceJoinsContainingText(input.quote);
    if (matches.length === 0) return { outcome: 'NOT_FOUND' };
    if (matches.length > 1) return { outcome: 'AMBIGUOUS' };
    const match = matches[0]!;
    const content = this.repository.readContentObject(match.contentId);
    if (content === null) return { outcome: 'NOT_FOUND' };
    const quote = Buffer.from(input.quote, 'utf8');
    const offset = content.payload.indexOf(quote);
    if (offset < 0) throw new SourceEvidenceStateCorrupt();
    const existing = this.repository
      .findSpansByEvidence(match.evidenceId)
      .find((span) => span.startUtf8Byte === offset && span.endUtf8Byte === offset + quote.byteLength);
    const span = existing ?? this.repository.insertEvidenceSpan({
      evidenceId: match.evidenceId,
      startUtf8Byte: offset,
      endUtf8Byte: offset + quote.byteLength,
      quoteSha256: digest(quote),
      lineStart: null,
      lineEnd: null,
      createdAtMs: Date.now(),
    });
    return {
      outcome: 'UNIQUE',
      span: this.views(this.repository.findSpanJoinsByIds([span.evidenceSpanId]))[0]!,
    };
  }

  findLatestRoleSpan(role: 'AGENT_GENERATED'): EvidenceSpanView | null {
    const join = this.repository.findLatestSpanJoinByRole(role);
    return join === null ? null : this.view(join);
  }

  findSourceDeletionTarget(sourceId: string): SourceDeletionIdentity | null {
    const source = this.repository.findSourceById(sourceId);
    return source === null ? null : { sourceId: source.sourceId, sourceGeneration: source.sourceGeneration };
  }

  markSourceDeletePending(sourceId: string, expectedGeneration: number): SourceDeletionIdentity {
    if (!this.repository.markSourceDeletePending(sourceId, expectedGeneration)) {
      throw new SourceEvidenceStateCorrupt();
    }
    const source = this.repository.findSourceById(sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    return { sourceId, sourceGeneration: source.sourceGeneration };
  }

  removeSourceContent(sourceId: string, expectedGeneration: number): void {
    this.repository.transact(() => {
      this.repository.removeSourceContent(sourceId, Date.now());
      if (!this.repository.markSourceContentRemoved(sourceId, expectedGeneration)) {
        throw new SourceEvidenceStateCorrupt();
      }
    });
  }

  applySourceDeletion(operation: { readonly sourceId: string; readonly sourceGeneration: number }): void {
    this.removeSourceContent(operation.sourceId, operation.sourceGeneration);
  }

  listSourceRevisionIds(sourceId: string): readonly string[] {
    return this.repository.listSourceRevisionIds(sourceId);
  }

  private replayConversation(sourceRevisionId: string, payloadSha256: string): SourceCommitResult {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(sourceRevisionId);
    const span = evidence === null ? null : this.repository.findSpansByEvidence(evidence.evidenceId)[0] ?? null;
    const source = revision === null ? null : this.repository.findSourceById(revision.sourceId);
    const content = revision?.contentId === null || revision?.contentId === undefined
      ? null
      : this.repository.readContentObject(revision.contentId);
    if (
      revision === null || evidence === null || span === null || source === null || content === null ||
      `sha256:${content.sha256}` !== payloadSha256
    ) throw new SourceEvidenceEventConflict();
    return {
      outcome: 'REPLAYED',
      sourceRevisionId,
      evidenceId: evidence.evidenceId,
      evidenceSpanId: span.evidenceSpanId,
      sourceGeneration: source.sourceGeneration,
    };
  }

  private replayFileImport(receipt: FileImportReceipt, input: IngestFileCommand): SourceFileImportCommit {
    const source = this.repository.findSourceById(receipt.sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    if (source.lifecycleState !== 'ACTIVE' || receipt.sourceDeletedAtMs !== null) {
      throw new SourceFileImportDeleted();
    }
    if (
      receipt.userId !== input.userId || receipt.fileOriginId !== input.fileOriginId ||
      receipt.mode !== input.mode ||
      receipt.originalSha256 !== input.originalSha256 ||
      receipt.canonicalSha256 !== input.canonicalSha256
    ) throw new SourceFileImportConflict();
    const revision = this.repository.findLatestRevision(receipt.sourceId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const span = evidence === null ? null : this.repository.findSpansByEvidence(evidence.evidenceId)[0] ?? null;
    if (revision === null || evidence === null || span === null) throw new SourceEvidenceStateCorrupt();
    return {
      outcome: 'REPLAYED',
      sourceId: receipt.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceId: evidence.evidenceId,
      evidenceSpanId: span.evidenceSpanId,
      distillationOperationId: receipt.distillationOperationId,
    };
  }

  private views(joins: readonly EvidenceSpanJoin[]): EvidenceSpanView[] {
    return joins.map((join) => this.view(join));
  }

  private view(join: EvidenceSpanJoin): EvidenceSpanView {
    const content = this.repository.readContentObject(join.contentId);
    const readable = join.lifecycleState === 'ACTIVE' && content !== null;
    const barrier = this.deletionBarriers.deletionBarrierFor('source', join.sourceId);
    const eligible = readable && barrier === null;
    let quote = '';
    if (content !== null) {
      const bytes = content.payload.subarray(join.startUtf8Byte, join.endUtf8Byte);
      if (digest(bytes) !== join.quoteSha256) throw new SourceEvidenceStateCorrupt();
      quote = bytes.toString('utf8');
    }
    return {
      evidenceSpanId: join.evidenceSpanId,
      evidenceId: join.evidenceId,
      sourceRevisionId: join.sourceRevisionId,
      sourceId: join.sourceId,
      revisionSeq: join.revisionSeq,
      fragmentOrdinal: join.fragmentOrdinal,
      role: join.role,
      occurredAtMs: join.occurredAtMs,
      capturedAtMs: join.capturedAtMs,
      receivedAtMs: join.committedAtMs,
      startUtf8Byte: join.startUtf8Byte,
      endUtf8Byte: join.endUtf8Byte,
      quoteSha256: join.quoteSha256,
      lineStart: join.lineStart,
      lineEnd: join.lineEnd,
      quote,
      eligibleForCognition: eligible,
      eligibleForContext: eligible,
    };
  }

  private requireConfigurationStore(): ConfigurationStore {
    if (this.configurationStore === null) throw new ConfigurationStoreMissing();
    return this.configurationStore;
  }
}
