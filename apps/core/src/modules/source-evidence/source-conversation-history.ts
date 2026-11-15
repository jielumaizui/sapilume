import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { SourceConnectorCapture } from './source-connector-capture.js';
import {
  ConversationHistoryDiscoveryGap,
  type ConversationHistoryEvent,
  ConversationHistoryImportDeadline,
  type ConversationHistoryPorts,
  ConversationHistoryPreviewInvalid,
  ConversationHistoryRangeNotImportable,
  type ConversationHistoryRangeRecord,
  type ConversationHistoryReader,
  ConversationHistoryReaderCancelled,
  ConversationHistoryReaderDrift,
  ConversationHistoryReaderReportInvalid,
  ConversationHistoryReadUnauthorized,
  type ConversationHistoryStreamRecord,
  ConversationHistoryStreamUnknown,
  HISTORY_EVENT_PAGE_MAX_BYTES,
  HISTORY_EVENT_PAGE_MAX_EVENTS,
  HISTORY_IMPORT_MAX_BUFFERED_BYTES,
  HISTORY_IMPORT_MAX_PLANNED_EVENTS,
  HISTORY_RANGE_PAGE_MAX_BYTES,
  HISTORY_RANGE_PAGE_MAX_RANGES,
  HISTORY_READER_CALL_TIMEOUT_MS,
  type HistoryImportOperationRecord,
  type HistoryImportPreviewRecord,
  historyEventContentCut,
  historyRangeImportStateFor,
  historyRangeSetDigest,
} from './source-conversation-history-contract.js';
import { importConversationHistoryEvent } from './source-conversation-history-import-event.js';
import { callHistoryReader, validateHistoryEventPage, validateHistoryRangePage } from './source-conversation-history-reader.js';
import { historyRangeCutFacts, historyRangeDisplayFacts, sameHistoryRangeReport } from './source-conversation-history-values.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

function readerReportInvalid(detail: string): never {
  throw new ConversationHistoryReaderReportInvalid(detail);
}

/**
 * SourceEvidence owner for restartable native-history discovery, COMPRESSED
 * confirmation and imports through the live ConnectorTurn/inbox identity.
 * MAINTENANCE work rechecks its exact Agent-scoped history grant per event.
 */
export class SourceConversationHistory implements OwnerWorkParticipant {
  readonly participantId = 'source-conversation-history';
  readonly lane = 'MAINTENANCE' as const;

  private ports: ConversationHistoryPorts | null = null;

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly capture: SourceConnectorCapture,
  ) {}

  attach(ports: ConversationHistoryPorts): void {
    if (this.ports !== null) throw new Error('conversation history ports are already attached');
    if (!Number.isInteger(ports.retryPolicy.maxAttempts) || ports.retryPolicy.maxAttempts < 1) {
      throw new Error('history import retry policy must be bounded');
    }
    if (
      !Number.isSafeInteger(ports.claimLeaseMs) ||
      ports.claimLeaseMs < 1 ||
      !Number.isSafeInteger(ports.previewTtlMs) ||
      ports.previewTtlMs < 1 ||
      !Number.isSafeInteger(ports.importDeadlineMs) ||
      ports.importDeadlineMs < 1
    ) {
      throw new Error('history import lease, preview TTL and deadline must be positive safe integers');
    }
    this.ports = ports;
  }

  /**
   * Registers one native history stream (idempotent on the four-part
   * identity). Only an empty stream may advance the same reader's version;
   * observed ranges and import receipts retain their original reader cut.
   */
  registerHistoryStream(input: {
    userId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    surfaceId: string;
    nativeSessionId: string;
    readerId: string;
    readerVersion: number;
  }): ConversationHistoryStreamRecord {
    return this.repository.transact(() => {
      const existing = this.repository.findHistoryStreamByIdentity(input);
      if (existing !== null) {
        if (existing.userId !== input.userId || existing.readerId !== input.readerId) {
          throw new ConversationHistoryReaderDrift(existing.historyStreamId);
        }
        if (existing.readerVersion !== input.readerVersion) {
          if (input.readerVersion < existing.readerVersion) throw new ConversationHistoryReaderDrift(existing.historyStreamId);
          if (
            !this.repository.replaceEmptyHistoryStreamReader({
              historyStreamId: existing.historyStreamId,
              readerId: existing.readerId,
              previousVersion: existing.readerVersion,
              nextVersion: input.readerVersion,
              nowMs: Date.now(),
            })
          )
            throw new ConversationHistoryReaderDrift(existing.historyStreamId);
          return this.requireStream(existing.historyStreamId);
        }
        return existing;
      }
      const nowMs = Date.now();
      const stream: ConversationHistoryStreamRecord = {
        historyStreamId: randomUUID(),
        userId: input.userId,
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        surfaceId: input.surfaceId,
        nativeSessionId: input.nativeSessionId,
        readerId: input.readerId,
        readerVersion: input.readerVersion,
        cursorJson: null,
        state: 'ACTIVE',
        discoveryGeneration: 1,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.repository.insertHistoryStream(stream);
      return stream;
    });
  }

  /** A stale history reader cannot prevent an already authorized live session from opening. */
  observeLiveSession(input: Parameters<SourceConversationHistory['registerHistoryStream']>[0]): void {
    try {
      this.registerHistoryStream(input);
    } catch (error) {
      if (!(error instanceof ConversationHistoryReaderDrift)) throw error;
      const existing = this.repository.findHistoryStreamByIdentity(input);
      if (existing === null || existing.userId !== input.userId || existing.readerId !== input.readerId || existing.readerVersion >= input.readerVersion) {
        throw error;
      }
    }
  }

  /**
   * Pages exactly one page of the reader's range report into the owner tables
   * and persists the opaque cursor in the same transaction, so a restart
   * resumes mid-stream from the next call. A range key is reported at most
   * once per discovery generation; an explicit restart re-observes the same
   * immutable native facts and refreshes legacy content cuts.
   */
  async discoverHistoryRanges(input: {
    historyStreamId: string;
    restart: boolean;
    signal?: AbortSignal;
  }): Promise<{ upserted: number; complete: boolean; stream: ConversationHistoryStreamRecord }> {
    const ports = this.requireAttached();
    const initial = this.requireStream(input.historyStreamId);
    const permission = this.requireHistoryReadGrant(initial.userId, initial.agentRegistrationId);
    const reader = this.requireReader(ports, initial);
    if (input.restart) {
      this.repository.transact(() => {
        const current = this.requireStream(input.historyStreamId);
        if (current.userId !== initial.userId || current.agentRegistrationId !== initial.agentRegistrationId) {
          throw new SourceEvidenceStateCorrupt();
        }
        this.repository.restartHistoryStreamDiscovery(input.historyStreamId, Date.now());
      });
    }
    const stream = this.requireStream(input.historyStreamId);
    if (stream.state === 'COMPLETED') return { upserted: 0, complete: true, stream };
    const deadlineAtMs = Date.now() + HISTORY_READER_CALL_TIMEOUT_MS;
    const reported = await callHistoryReader(
      input.signal ?? new AbortController().signal,
      deadlineAtMs,
      (signal) =>
        reader.describeRanges({
          nativeSessionId: stream.nativeSessionId,
          cursor: stream.cursorJson,
          signal,
          deadlineAtMs,
          maxRanges: HISTORY_RANGE_PAGE_MAX_RANGES,
          maxBytes: HISTORY_RANGE_PAGE_MAX_BYTES,
        }),
      ports.readerCancellationSettlementMs,
    );
    const report = validateHistoryRangePage(reported, stream.cursorJson, HISTORY_RANGE_PAGE_MAX_BYTES);
    this.repository.transact(() => {
      const inside = this.requireStream(input.historyStreamId);
      const known = new Map(
        this.repository
          .findHistoryRangesByNativeKeys({
            historyStreamId: inside.historyStreamId,
            nativeRangeKeys: report.ranges.map((range) => range.nativeRangeKey),
          })
          .map((range) => [range.nativeRangeKey, range] as const),
      );
      if (inside.cursorJson !== stream.cursorJson || inside.discoveryGeneration !== stream.discoveryGeneration) {
        readerReportInvalid('the stream cursor changed while the reader call was in flight');
      }
      const recheck = ports.eligibility.check({
        userId: inside.userId,
        permissionId: permission.permissionId,
      });
      if (!recheck.granted || recheck.generation !== permission.generation) {
        throw new ConversationHistoryReadUnauthorized();
      }
      for (const rangeReport of report.ranges) {
        const existing = known.get(rangeReport.nativeRangeKey);
        if (existing === undefined) continue;
        if (existing.lastObservedGeneration === inside.discoveryGeneration) {
          readerReportInvalid('the range stream repeats a native range key in one discovery generation');
        }
        if (!sameHistoryRangeReport(existing, rangeReport)) {
          readerReportInvalid('a previously observed native range changed immutable facts');
        }
      }
      let nextRangeSeq = this.repository.nextHistoryRangeSequence(inside.historyStreamId);
      for (const rangeReport of report.ranges) {
        const existing = known.get(rangeReport.nativeRangeKey);
        if (existing === undefined) {
          this.insertRange(inside, nextRangeSeq, rangeReport);
          nextRangeSeq += 1;
        } else if (
          !this.repository.observeExistingHistoryRange({
            historyRangeId: existing.historyRangeId,
            expectedPriorGeneration: existing.lastObservedGeneration,
            discoveryGeneration: inside.discoveryGeneration,
            contentSha256: rangeReport.contentSha256,
            contentByteLength: rangeReport.contentByteLength,
            nowMs: Date.now(),
          })
        ) {
          throw new SourceEvidenceStateCorrupt();
        }
      }
      if (report.complete) {
        const missing = this.repository.countHistoryRangesNotObserved(inside.historyStreamId, inside.discoveryGeneration);
        if (missing > 0) throw new ConversationHistoryDiscoveryGap(missing);
      }
      this.repository.updateHistoryStreamDiscovery({
        historyStreamId: inside.historyStreamId,
        cursorJson: report.nextCursor,
        state: report.complete ? 'COMPLETED' : 'ACTIVE',
        nowMs: Date.now(),
      });
    });
    return {
      upserted: report.ranges.length,
      complete: report.complete,
      stream: this.requireStream(input.historyStreamId),
    };
  }

  assertHistoryReadAuthorized(input: { userId: string; agentRegistrationId: string }): void {
    this.requireHistoryReadGrant(input.userId, input.agentRegistrationId);
  }

  historyStream(historyStreamId: string): ConversationHistoryStreamRecord | null {
    return this.repository.findHistoryStream(historyStreamId);
  }

  listHistoryStreams(userId: string): readonly ConversationHistoryStreamRecord[] {
    return this.repository.listHistoryStreams(userId);
  }

  historyStreamsPage(input: {
    userId: string;
    agentRegistrationId: string | null;
    afterCreatedAtMs: number | null;
    afterHistoryStreamId: string | null;
    limit: number;
  }): readonly ConversationHistoryStreamRecord[] {
    return this.repository.listHistoryStreamsPage(input);
  }

  listHistoryRanges(historyStreamId: string): readonly ConversationHistoryRangeRecord[] {
    return this.repository.listHistoryRanges(historyStreamId);
  }

  historyRangesPage(input: { historyStreamId: string; afterRangeSeq: number | null; limit: number }): readonly ConversationHistoryRangeRecord[] {
    return this.repository.listHistoryRangesPage(input);
  }

  countHistoryRanges(historyStreamId: string): number {
    return this.repository.countHistoryRanges(historyStreamId);
  }

  /** Content-free terminal failures for the Needs Attention projection. */
  failedHistoryImportOperations(): readonly HistoryImportOperationRecord[] {
    return this.repository.listFailedHistoryImportOperations();
  }

  historyImportOperation(operationId: string): HistoryImportOperationRecord | null {
    return this.repository.findHistoryImportOperation(operationId);
  }

  /**
   * Requests the import of ORIGINAL_* ranges under the current exact
   * Agent-scoped CONVERSATION_HISTORY_READ grant. COMPRESSED ranges refuse this
   * path — only a CONFIRMED preview releases them; UNAVAILABLE ranges are
   * never read.
   */
  requestHistoryImport(input: { userId: string; historyStreamId: string; historyRangeIds: readonly string[] }): HistoryImportOperationRecord {
    const ports = this.requireAttached();
    return this.repository.transact(() => {
      const stream = this.requireStream(input.historyStreamId);
      if (stream.userId !== input.userId) throw new ConversationHistoryStreamUnknown(input.historyStreamId);
      const ranges = this.requireImportableRanges(stream, input.historyRangeIds);
      return this.createImportOperation(ports, stream, ranges, false);
    });
  }

  /**
   * Creates the durable COMPRESSED gate preview (idempotent per
   * user+requestId). The display facts and the length-prefixed range-set
   * digest cover every COMPRESSED range still awaiting confirmation; no range
   * content is read to build it.
   */
  createHistoryImportPreview(input: { requestId: string; userId: string; historyStreamId: string }): HistoryImportPreviewRecord {
    const ports = this.requireAttached();
    const stream = this.requireStream(input.historyStreamId);
    if (stream.userId !== input.userId) throw new ConversationHistoryStreamUnknown(input.historyStreamId);
    const replay = this.repository.findHistoryImportPreviewByRequest(input.userId, input.requestId);
    if (replay !== null) {
      if (replay.historyStreamId !== input.historyStreamId) {
        throw new ConversationHistoryPreviewInvalid('REQUEST_CONFLICT');
      }
      if (replay.status === 'CONFIRMED') throw new ConversationHistoryPreviewInvalid('CONSUMED');
      if (replay.status === 'EXPIRED') throw new ConversationHistoryPreviewInvalid('EXPIRED');
      return replay;
    }
    this.requireReader(ports, stream);
    const gated = this.gatedCompressedRanges(stream.historyStreamId);
    if (gated.length === 0) throw new ConversationHistoryPreviewInvalid('NOTHING_TO_CONFIRM');
    const displayRanges = historyRangeDisplayFacts(gated);
    const nowMs = Date.now();
    const preview: HistoryImportPreviewRecord = {
      previewId: randomUUID(),
      requestId: input.requestId,
      userId: input.userId,
      historyStreamId: stream.historyStreamId,
      rangeSetDigest: historyRangeSetDigest(stream, historyRangeCutFacts(gated)),
      compressedRangeCount: gated.length,
      plannedEventCount: gated.reduce((sum, range) => sum + range.plannedEventCount, 0),
      displayJson: JSON.stringify({
        agentRegistrationId: stream.agentRegistrationId,
        connectorInstallationId: stream.connectorInstallationId,
        surfaceId: stream.surfaceId,
        nativeSessionId: stream.nativeSessionId,
        ranges: displayRanges,
      }),
      status: 'ACTIVE',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ports.previewTtlMs,
      confirmedAtMs: null,
      importOperationId: null,
    };
    this.repository.insertHistoryImportPreview(preview);
    return preview;
  }

  historyImportPreview(previewId: string): HistoryImportPreviewRecord | null {
    return this.repository.findHistoryImportPreview(previewId);
  }

  historyImportPreviewByRequest(userId: string, requestId: string): HistoryImportPreviewRecord | null {
    return this.repository.findHistoryImportPreviewByRequest(userId, requestId);
  }

  /**
   * Confirms one ACTIVE preview: recomputes the range-set digest from the
   * current owner rows (any drift, expiry or consumption rejects), creates the
   * import operation with its exact Agent history-read grant and releases exactly the
   * previewed ranges into it through one state CAS. The ranges keep their
   * COMPRESSED fidelity — confirmation authorizes the loss, it never launders
   * it into ORIGINAL.
   */
  confirmHistoryImportPreview(input: { previewId: string; userId: string }): HistoryImportOperationRecord {
    const ports = this.requireAttached();
    return this.repository.transact(() => {
      const preview = this.repository.findHistoryImportPreview(input.previewId);
      if (preview === null || preview.userId !== input.userId) {
        throw new ConversationHistoryPreviewInvalid('NOT_FOUND');
      }
      if (preview.status === 'CONFIRMED') throw new ConversationHistoryPreviewInvalid('CONSUMED');
      if (preview.status === 'EXPIRED' || preview.expiresAtMs <= Date.now()) {
        throw new ConversationHistoryPreviewInvalid('EXPIRED');
      }
      const stream = this.requireStream(preview.historyStreamId);
      this.requireReader(ports, stream);
      const gated = this.gatedCompressedRanges(stream.historyStreamId);
      if (gated.length !== preview.compressedRangeCount || historyRangeSetDigest(stream, historyRangeCutFacts(gated)) !== preview.rangeSetDigest) {
        throw new ConversationHistoryPreviewInvalid('DRIFTED');
      }
      const operation = this.createImportOperation(ports, stream, gated, true);
      if (!this.repository.confirmHistoryImportPreview(preview.previewId, operation.operationId, Date.now())) {
        throw new SourceEvidenceStateCorrupt();
      }
      return operation;
    });
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    const ports = this.requireAttached();
    this.repository.expireHistoryImportPreviews(nowMs, 100);
    return this.repository.claimDueHistoryImportOperations(nowMs, limit, ports.claimLeaseMs).map((claim) => ({
      ownerId: this.participantId,
      workId: claim.operationId,
      claimToken: claim.claimToken,
      leaseUntilMs: claim.leaseUntilMs,
      deadlineMs: Math.min(claim.leaseUntilMs, claim.deadlineAtMs),
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.repository.renewHistoryImportClaim(claim.claimToken, leaseUntilMs, Date.now());
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const ports = this.requireAttached();
    const operation = this.repository.claimedHistoryImportOperation(claim.claimToken);
    if (operation === null) throw new SourceEvidenceStateCorrupt();
    const stream = this.requireStream(operation.historyStreamId);
    const reader = this.requireReader(ports, stream);
    this.repository.beginHistoryImportExecution(operation.operationId, Date.now());
    // The in-flight fence is this operation's own exact grant: an unrelated
    // grant event moves the use-kind generation but never revokes this cut.
    const authorization = (): boolean => {
      const check = ports.eligibility.check({
        userId: stream.userId,
        permissionId: operation.authorizationPermissionId,
      });
      return check.granted && check.generation === operation.authorizationGeneration;
    };
    if (!authorization()) {
      this.finishOperation(claim.claimToken, operation.operationId, 'REVOKED', 'HISTORY_IMPORT_GRANT_REVOKED');
      return;
    }
    const ranges = this.repository.listHistoryImportOperationRanges(operation.operationId);
    const pendingImports: Array<{
      range: ConversationHistoryRangeRecord;
      events: ConversationHistoryEvent[];
    }> = [];
    const eventKeys = new Set<string>();
    let bufferedBytes = 0;
    for (const range of ranges) {
      if (range.importState !== 'PENDING') continue;
      let cursor: string | null = null;
      let reportedEventCount = 0;
      const events: ConversationHistoryEvent[] = [];
      for (;;) {
        if (signal.aborted) throw new ConversationHistoryReaderCancelled();
        if (Date.now() >= operation.deadlineAtMs) throw new ConversationHistoryImportDeadline();
        if (!authorization()) {
          this.finishOperation(claim.claimToken, operation.operationId, 'REVOKED', 'HISTORY_IMPORT_GRANT_REVOKED');
          return;
        }
        const deadlineAtMs = Math.min(operation.deadlineAtMs, Date.now() + HISTORY_READER_CALL_TIMEOUT_MS);
        const remainingBytes = HISTORY_IMPORT_MAX_BUFFERED_BYTES - bufferedBytes;
        if (remainingBytes <= 0) {
          readerReportInvalid(`the event stream exceeds the ${HISTORY_IMPORT_MAX_BUFFERED_BYTES} byte import budget`);
        }
        const maxBytes = Math.min(HISTORY_EVENT_PAGE_MAX_BYTES, ports.inboxLimits.maxPendingPayloadBytes, remainingBytes);
        const reported = await callHistoryReader(
          signal,
          deadlineAtMs,
          (callSignal) =>
            reader.readRangeEvents({
              nativeSessionId: stream.nativeSessionId,
              nativeRangeKey: range.nativeRangeKey,
              cursor,
              signal: callSignal,
              deadlineAtMs,
              maxEvents: HISTORY_EVENT_PAGE_MAX_EVENTS,
              maxBytes,
            }),
          ports.readerCancellationSettlementMs,
        );
        const { page, bytes: pageBytes } = validateHistoryEventPage(reported, cursor, maxBytes);
        if (reportedEventCount + page.events.length > range.plannedEventCount) {
          readerReportInvalid('the event stream exceeds its admitted planned event count');
        }
        const pageKeys = page.events.map((event) => JSON.stringify([event.nativeTurnId, event.eventKind, event.nativeEvent ?? null]));
        if (new Set(pageKeys).size !== pageKeys.length || pageKeys.some((key) => eventKeys.has(key))) {
          readerReportInvalid('the event stream repeats a native event identity');
        }
        pageKeys.forEach((key) => {
          eventKeys.add(key);
        });
        reportedEventCount += page.events.length;
        bufferedBytes += pageBytes;
        events.push(...page.events);
        this.repository.renewHistoryImportClaim(claim.claimToken, Date.now() + ports.claimLeaseMs, Date.now());
        if (page.complete) break;
        cursor = page.nextCursor;
      }
      const contentCut = historyEventContentCut(events);
      if (range.contentSha256 === null || contentCut.contentSha256 !== range.contentSha256 || contentCut.contentByteLength !== range.contentByteLength) {
        readerReportInvalid('the event stream changed after its admitted content cut');
      }
      pendingImports.push({ range, events });
    }
    for (const { range, events } of pendingImports) {
      let imported = 0;
      for (const event of events) {
        if (signal.aborted) throw new ConversationHistoryReaderCancelled();
        if (Date.now() >= operation.deadlineAtMs) throw new ConversationHistoryImportDeadline();
        if (!authorization()) {
          this.finishOperation(claim.claimToken, operation.operationId, 'REVOKED', 'HISTORY_IMPORT_GRANT_REVOKED');
          return;
        }
        if (
          importConversationHistoryEvent({
            capture: this.capture,
            ports,
            stream,
            operation,
            historyRangeId: range.historyRangeId,
            permissionGeneration: operation.authorizationGeneration,
            event,
          }) === 'imported'
        ) {
          imported += 1;
        }
        this.repository.renewHistoryImportClaim(claim.claimToken, Date.now() + ports.claimLeaseMs, Date.now());
      }
      this.repository.completeHistoryRange(range.historyRangeId, imported, Date.now());
    }
    this.finishOperation(claim.claimToken, operation.operationId, 'COMPLETED', null);
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const ports = this.requireAttached();
    const work = this.repository.claimedHistoryImportOperation(claim.claimToken);
    if (work === null) return;
    const attempts = work.attemptCount + 1;
    const terminal = failure.errorCode === 'CONVERSATION_HISTORY_READER_DRIFT' || attempts >= ports.retryPolicy.maxAttempts;
    const failedAtMs = Date.now();
    // The terminal transition and the range release commit atomically: a
    // FAILED operation never leaves its ranges bound to a dead receipt.
    this.repository.transact(() => {
      const importedEventCount = this.committedImportedEventCount(work.operationId);
      this.repository.failHistoryImportClaim(claim.claimToken, {
        errorCode: failure.errorCode,
        importedEventCount,
        nextRetryAtMs: terminal ? null : failedAtMs + ports.retryPolicy.delayMs(attempts, work.operationId),
        terminal,
        failedAtMs,
      });
      if (terminal) {
        this.repository.releaseHistoryImportOperationRanges(work.operationId, failedAtMs);
      }
    });
    if (terminal) {
      ports.onTerminalFailure?.({
        operationId: work.operationId,
        errorCode: failure.errorCode,
        attempts,
      });
    }
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.repository.recoverExpiredHistoryImportClaims(nowMs);
  }

  private createImportOperation(
    ports: ConversationHistoryPorts,
    stream: ConversationHistoryStreamRecord,
    ranges: readonly ConversationHistoryRangeRecord[],
    releaseConfirmationGate: boolean,
  ): HistoryImportOperationRecord {
    this.requireReader(ports, stream);
    const nowMs = Date.now();
    const operationId = randomUUID();
    const plannedEventCount = ranges.reduce((sum, range) => sum + range.plannedEventCount, 0);
    if (!Number.isSafeInteger(plannedEventCount) || plannedEventCount > HISTORY_IMPORT_MAX_PLANNED_EVENTS) {
      throw new ConversationHistoryRangeNotImportable(`the selected ranges exceed the ${HISTORY_IMPORT_MAX_PLANNED_EVENTS} event admission budget`);
    }
    const grant = this.requireHistoryReadGrant(stream.userId, stream.agentRegistrationId);
    const operation: HistoryImportOperationRecord = {
      operationId,
      historyStreamId: stream.historyStreamId,
      state: 'PENDING',
      claimToken: null,
      leaseUntilMs: null,
      attemptCount: 0,
      nextRetryAtMs: null,
      authorizationPermissionId: grant.permissionId,
      authorizationGeneration: grant.generation,
      rangeSetDigest: historyRangeSetDigest(stream, historyRangeCutFacts(ranges)),
      readerId: stream.readerId,
      readerVersion: stream.readerVersion,
      deadlineAtMs: nowMs + ports.importDeadlineMs,
      plannedEventCount,
      importedEventCount: 0,
      lastErrorCode: null,
      startedAtMs: null,
      finishedAtMs: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.repository.insertHistoryImportOperation(operation);
    const bound = this.repository.bindHistoryRangesToOperation({
      operationId,
      historyRangeIds: ranges.map((range) => range.historyRangeId),
      releaseConfirmationGate,
      nowMs,
    });
    if (bound !== ranges.length) throw new SourceEvidenceStateCorrupt();
    return operation;
  }

  private requireHistoryReadGrant(userId: string, agentRegistrationId: string): { permissionId: string; generation: number } {
    const grant = this.requireAttached().historyReadGrant({ userId, agentRegistrationId });
    if (grant === null) throw new ConversationHistoryReadUnauthorized();
    return grant;
  }

  private finishOperation(claimToken: string, operationId: string, state: 'COMPLETED' | 'REVOKED', lastErrorCode: string | null): void {
    // The terminal write and the range release commit in one transaction.
    this.repository.transact(() => {
      if (state === 'REVOKED') {
        // A revoked authorization frees every unimported range: ORIGINAL ranges
        // become requestable again and COMPRESSED ranges fall back behind the
        // confirmation gate. Imported ranges keep their binding as the receipt.
        this.repository.releaseHistoryImportOperationRanges(operationId, Date.now());
      }
      const importedEventCount = this.committedImportedEventCount(operationId);
      const operation = this.repository.findHistoryImportOperation(operationId);
      if (operation === null) throw new SourceEvidenceStateCorrupt();
      // A reader-reported plan that disagrees with the committed count is
      // noted on the receipt (content-free), never silently reconciled.
      const driftNote = state === 'COMPLETED' && importedEventCount !== operation.plannedEventCount ? 'HISTORY_IMPORT_COUNT_DRIFT' : null;
      this.repository.completeHistoryImportOperation(claimToken, {
        state,
        importedEventCount,
        lastErrorCode: lastErrorCode ?? driftNote,
        finishedAtMs: Date.now(),
      });
    });
  }

  private committedImportedEventCount(operationId: string): number {
    const importedEventCount = this.repository
      .listHistoryImportOperationRanges(operationId)
      .filter((range) => range.importState === 'IMPORTED')
      .reduce((sum, range) => sum + range.importedEventCount, 0);
    if (!Number.isSafeInteger(importedEventCount) || importedEventCount < 0) throw new SourceEvidenceStateCorrupt();
    return importedEventCount;
  }

  private requireImportableRanges(stream: ConversationHistoryStreamRecord, historyRangeIds: readonly string[]): ConversationHistoryRangeRecord[] {
    if (historyRangeIds.length === 0) {
      throw new ConversationHistoryRangeNotImportable('no ranges requested');
    }
    const byId = new Map(this.repository.listHistoryRanges(stream.historyStreamId).map((range) => [range.historyRangeId, range] as const));
    return historyRangeIds.map((historyRangeId) => {
      const range = byId.get(historyRangeId);
      if (range === undefined) {
        throw new ConversationHistoryRangeNotImportable(`${historyRangeId} is not in this stream`);
      }
      if (range.fidelity === 'UNAVAILABLE') {
        throw new ConversationHistoryRangeNotImportable(`${historyRangeId} is UNAVAILABLE`);
      }
      if (range.contentSha256 === null) {
        throw new ConversationHistoryRangeNotImportable(`${historyRangeId} has no immutable content cut; rediscover the stream first`);
      }
      if (range.fidelity === 'COMPRESSED') {
        throw new ConversationHistoryRangeNotImportable(`${historyRangeId} is COMPRESSED and requires a confirmed preview`);
      }
      if (range.importState !== 'PENDING' || range.importOperationId !== null) {
        throw new ConversationHistoryRangeNotImportable(`${historyRangeId} is already settled`);
      }
      return range;
    });
  }

  private gatedCompressedRanges(historyStreamId: string): ConversationHistoryRangeRecord[] {
    return this.repository
      .listHistoryRanges(historyStreamId)
      .filter((range) => range.fidelity === 'COMPRESSED' && range.importState === 'AWAITING_CONFIRMATION');
  }

  private insertRange(
    stream: ConversationHistoryStreamRecord,
    rangeSeq: number,
    report: import('./source-conversation-history-contract.js').ConversationHistoryRangeReport,
  ): void {
    const nowMs = Date.now();
    this.repository.insertHistoryRange({
      historyRangeId: randomUUID(),
      historyStreamId: stream.historyStreamId,
      nativeRangeKey: report.nativeRangeKey,
      rangeSeq,
      fidelity: report.fidelity,
      missingReason: report.missingReason,
      compressionSource: report.compressionSource,
      estimatedLossNote: report.estimatedLossNote,
      plannedEventCount: report.plannedEventCount,
      contentSha256: report.contentSha256,
      contentByteLength: report.contentByteLength,
      importedEventCount: 0,
      importState: historyRangeImportStateFor(report.fidelity),
      importOperationId: null,
      lastObservedGeneration: stream.discoveryGeneration,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
  }

  private requireStream(historyStreamId: string): ConversationHistoryStreamRecord {
    const stream = this.repository.findHistoryStream(historyStreamId);
    if (stream === null) throw new ConversationHistoryStreamUnknown(historyStreamId);
    return stream;
  }

  private requireReader(ports: ConversationHistoryPorts, stream: ConversationHistoryStreamRecord): ConversationHistoryReader {
    const reader = ports.readerFor(stream.readerId, stream.readerVersion);
    if (reader === null || reader.readerId !== stream.readerId || reader.readerVersion !== stream.readerVersion) {
      throw new ConversationHistoryReaderDrift(stream.historyStreamId);
    }
    return reader;
  }

  private requireAttached(): ConversationHistoryPorts {
    if (this.ports === null) throw new Error('conversation history ports are not attached');
    return this.ports;
  }
}
