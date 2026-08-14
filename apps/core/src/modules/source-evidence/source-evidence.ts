import { scheduler } from 'node:timers/promises';
import {
  ConfigurationValueInvalid,
  type ConfigurationStore,
} from '../../application/configuration-store.js';
import {
  EvidenceReadRequestSchema,
  FILE_MAX_SIZE_MIB_DEFAULT,
  FILE_MAX_SIZE_MIB_KEY,
  FILE_MAX_SIZE_MIB_MAX,
  FILE_MAX_SIZE_MIB_MIN,
  EXPORT_SPAN_READ_MAX_REFS,
  type ConversationStreamWindow,
  type ConversationStreamWindowTurn,
  type DeletionBarrierPort,
  type EvidenceBundle,
  type EvidenceReadRequest,
  type EvidenceSpanJoin,
  type EvidenceSpanView,
  type ExportEvidenceSpan,
  type ExportEvidenceSpanPage,
  type FileDistillationWindow,
  type FileImportReceipt,
  type IngestFileCommand,
  type PreparedFileIngestion,
  type SourceDistillationContext,
  type SourceFileImportCommit,
  type SourceFolderRecord,
  type SourceOrganizationRecord,
  type SourceRecord,
  type SourceRevisionRecord,
  type StreamWindowRevision,
} from './source-evidence-contract.js';
import { SourceSpanNativeLocatorSchema, type SourceSpanNativeLocator } from './source-span-locators.js';
import type { SourceSpanCursor } from './source-evidence-persistence-contract.js';
import type {
  ExactQuoteResolution,
  SourceEvidenceRepository,
  SourceRepresentationRecord,
} from './source-evidence-persistence-contract.js';
import { bindFileImportTerminalResult } from './source-file-import-receipt.js';
import { SourceConnectorCapture } from './source-connector-capture.js';
import { SourceConversationHistory } from './source-conversation-history.js';
import { SourceDirectorySync } from './source-directory-bindings.js';
import { SourceFileCommitService } from './source-file-commit-service.js';
import type { OfficeParsePort } from './source-parsers.js';
import {
  ConfigurationStoreMissing,
  ExactQuoteIndexUnavailable,
  ExactQuoteTooShort,
  SourceEvidenceReadInvalid,
  SourceEvidenceStateCorrupt,
  SourceFileImportConflict,
  SourceFolderConflict,
  SourceOrganizationConflict,
  paragraphBoundaries,
  sourceDigest as digest,
  unicodeScalarLength,
} from './source-evidence-values.js';

const EXACT_QUOTE_TIMER_TURN_BUDGET_MS = 8;

export interface FileMaxSizeMiBView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export interface SourceDeletionIdentity {
  readonly sourceId: string;
  readonly sourceGeneration: number;
  readonly displayName: string | null;
}


/** Canonical Source, revision, content and exact-span owner for the global runtime. */
export class SourceEvidence {
  readonly participantName = 'SOURCE_CONTENT';
  readonly participantId = 'source-evidence';
  readonly connectorCapture: SourceConnectorCapture;
  readonly directorySync: SourceDirectorySync;
  readonly conversationHistory: SourceConversationHistory;
  private readonly fileCommits: SourceFileCommitService;
  private exactQuoteReadTail: Promise<void> = Promise.resolve();
  private exactQuoteTimerTurnDeadlineMs = performance.now() + EXACT_QUOTE_TIMER_TURN_BUDGET_MS;

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
    private readonly configurationStore: ConfigurationStore | null = null,
    officeParser: OfficeParsePort | null = null,
  ) {
    this.connectorCapture = new SourceConnectorCapture(repository);
    this.fileCommits = new SourceFileCommitService(repository, officeParser);
    this.conversationHistory = new SourceConversationHistory(repository, this.connectorCapture);
    this.directorySync = new SourceDirectorySync(repository, {
      prepareFile: (command) => this.prepareFileIngestion(command),
      commitFile: (prepared) => this.commitPreparedFile(prepared),
      fileMaxSizeBytes: () => this.effectiveFileMaxSizeBytes(),
    });
  }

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

  private effectiveFileMaxSizeBytes(): number {
    const effectiveMiB = this.configurationStore === null
      ? FILE_MAX_SIZE_MIB_DEFAULT
      : this.currentFileMaxSizeMiB();
    return effectiveMiB * 1024 * 1024;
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

  async prepareFileIngestion(rawCommand: IngestFileCommand): Promise<PreparedFileIngestion> {
    const prepared = await this.fileCommits.prepare(rawCommand);
    // Boundary/hash preparation is intentionally outside the owner commit;
    // enter a timer turn before the bounded SQLite transaction begins.
    await scheduler.wait(0);
    return prepared;
  }

  /** Content-free representation facts for the Source Inspector (FILE detail). */
  sourceRepresentation(sourceRevisionId: string): SourceRepresentationRecord | null {
    return this.repository.findSourceRepresentation(sourceRevisionId);
  }

  commitPreparedFile(prepared: PreparedFileIngestion): SourceFileImportCommit {
    return this.fileCommits.commit(prepared);
  }

  findImportByRequestId(importRequestId: string): FileImportReceipt | null {
    return this.repository.findImportByRequestId(importRequestId);
  }

  listSourceFolders(): readonly SourceFolderRecord[] {
    return this.repository.listSourceFolders();
  }

  createSourceFolder(input: {
    parentFolderId: string | null;
    displayName: string;
  }): SourceFolderRecord {
    const displayName = this.folderName(input.displayName);
    return this.repository.transact(() => {
      if (input.parentFolderId !== null && this.repository.findSourceFolder(input.parentFolderId) === null) {
        throw new SourceFolderConflict('The parent SourceFolder does not exist');
      }
      return this.repository.insertSourceFolder({
        parentFolderId: input.parentFolderId,
        displayName,
        createdAtMs: Date.now(),
      });
    });
  }

  updateSourceFolder(input: {
    folderId: string;
    parentFolderId: string | null;
    displayName: string;
    expectedFolderRevision: number;
  }): SourceFolderRecord {
    const displayName = this.folderName(input.displayName);
    return this.repository.transact(() => {
      const current = this.repository.findSourceFolder(input.folderId);
      if (current?.folderRevision !== input.expectedFolderRevision) throw new SourceFolderConflict();
      if (input.parentFolderId !== null) {
        const folders = new Map(this.repository.listSourceFolders().map((folder) => [folder.folderId, folder]));
        let cursor: string | null = input.parentFolderId;
        while (cursor !== null) {
          if (cursor === input.folderId) throw new SourceFolderConflict('SourceFolder hierarchy cannot cycle');
          const parent: SourceFolderRecord | undefined = folders.get(cursor);
          if (parent === undefined) throw new SourceFolderConflict('The parent SourceFolder does not exist');
          cursor = parent.parentFolderId;
        }
      }
      const updated = this.repository.updateSourceFolder({ ...input, displayName, updatedAtMs: Date.now() });
      if (updated === null) throw new SourceFolderConflict();
      return updated;
    });
  }

  deleteSourceFolder(input: { folderId: string; expectedFolderRevision: number }): void {
    this.repository.transact(() => {
      const current = this.repository.findSourceFolder(input.folderId);
      if (current?.folderRevision !== input.expectedFolderRevision) throw new SourceFolderConflict();
      if (!this.repository.deleteSourceFolder({
        ...input,
        parentFolderId: current.parentFolderId,
        updatedAtMs: Date.now(),
      })) throw new SourceFolderConflict();
    });
  }

  organizeSource(input: {
    sourceId: string;
    displayName: string | null;
    folderId: string | null;
    expectedOrganizationRevision: number;
  }): SourceOrganizationRecord {
    return this.repository.transact(() => {
      const source = this.repository.findSourceById(input.sourceId);
      if (source === null || source.lifecycleState !== 'ACTIVE') throw new SourceOrganizationConflict();
      if (input.folderId !== null && this.repository.findSourceFolder(input.folderId) === null) {
        throw new SourceFolderConflict('The target SourceFolder does not exist');
      }
      const current = this.repository.findSourceOrganization(input.sourceId);
      const updated = this.repository.saveSourceOrganization({
        sourceId: input.sourceId,
        displayName: input.displayName === null ? null : this.folderName(input.displayName),
        folderId: input.folderId,
        observedPathHint: current?.observedPathHint ?? null,
        expectedOrganizationRevision: input.expectedOrganizationRevision,
      });
      if (updated === null) throw new SourceOrganizationConflict();
      return updated;
    });
  }

  sourceOrganization(sourceId: string): SourceOrganizationRecord | null {
    return this.repository.findSourceOrganization(sourceId);
  }

  exactQuoteIndexReadiness(): 'CURRENT' | 'UPDATING' | 'FAILED' {
    return this.repository.exactQuoteIndex.readiness();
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

  inspectSource(sourceId: string, input: {
    readonly focusEvidenceSpanId?: string;
    readonly after?: SourceSpanCursor;
    readonly limit?: number;
  } = {}): {
    source: SourceRecord;
    latestRevision: SourceRevisionRecord | null;
    spans: readonly EvidenceSpanView[];
    evidenceSpanCount: number;
    nextSpanCursor: SourceSpanCursor | null;
    focusEvidenceSpanId: string | null;
  } | null {
    const source = this.repository.findSourceById(sourceId);
    if (source === null) return null;
    const latestRevision = this.repository.findLatestRevision(sourceId);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new SourceEvidenceReadInvalid('Source detail span limit must be 1—100');
    }
    const page = this.repository.findSpanJoinsForSource({
      sourceId,
      after: input.after ?? null,
      limit: limit + 1,
    });
    const selected = page.slice(0, limit);
    const last = selected.at(-1);
    const nextSpanCursor = page.length > limit && last !== undefined ? {
      revisionSeq: last.revisionSeq,
      fragmentOrdinal: last.fragmentOrdinal,
      startUtf8Byte: last.startUtf8Byte,
      endUtf8Byte: last.endUtf8Byte,
      evidenceSpanId: last.evidenceSpanId,
    } : null;
    const focused = input.focusEvidenceSpanId === undefined
      ? null
      : this.repository.findSpanJoinsByIds([input.focusEvidenceSpanId])[0] ?? null;
    const focusEvidenceSpanId = focused?.sourceId === sourceId ? focused.evidenceSpanId : null;
    const joins = focused !== null && focusEvidenceSpanId !== null &&
      !selected.some((span) => span.evidenceSpanId === focusEvidenceSpanId)
      ? [focused, ...selected]
      : selected;
    return {
      source,
      latestRevision,
      spans: this.views(joins),
      evidenceSpanCount: this.repository.countSpansForSource(sourceId),
      nextSpanCursor,
      focusEvidenceSpanId,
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

  /**
   * The one export span eligibility judgment: revision pairing is the
   * caller's check; here an exportable span belongs to an ACTIVE Source
   * whose content object is still present and sits behind no deletion
   * barrier. exportEvidenceSpans and measureExportEvidenceSpans both decide
   * through this predicate — the two reads are the same truth at two
   * depths, and any drift between them would make a frozen preview count
   * unverifiable.
   */
  private exportSpanEligible(join: EvidenceSpanJoin): boolean {
    return join.lifecycleState === 'ACTIVE' &&
      this.repository.readContentObject(join.contentId) !== null &&
      this.deletionBarriers.deletionBarrierFor('source', join.sourceId) === null;
  }

  /**
   * The human-readable export span read (P2-01E): resolves exact
   * (span, source revision) refs to byte-verified quotes with native
   * locators. Spans of an unreadable or deletion-barriered Source are
   * omitted and counted; the caller's cut fence turns that drift into STALE.
   */
  exportEvidenceSpans(input: {
    readonly refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[];
  }): ExportEvidenceSpanPage {
    if (
      input.refs.length > EXPORT_SPAN_READ_MAX_REFS ||
      input.refs.some((ref) => ref.evidenceSpanId.length === 0 || ref.sourceRevisionId.length === 0)
    ) {
      throw new SourceEvidenceReadInvalid(`export span reads are bounded at ${EXPORT_SPAN_READ_MAX_REFS} refs`);
    }
    const joins = new Map(
      this.repository
        .findSpanJoinsByIds(input.refs.map((ref) => ref.evidenceSpanId))
        .map((join) => [join.evidenceSpanId, join] as const),
    );
    const spans: ExportEvidenceSpan[] = [];
    let omittedCount = 0;
    for (const ref of input.refs) {
      const join = joins.get(ref.evidenceSpanId);
      if (
        join === undefined ||
        join.sourceRevisionId !== ref.sourceRevisionId ||
        !this.exportSpanEligible(join)
      ) {
        omittedCount += 1;
        continue;
      }
      const view = this.view(join);
      if (!view.eligibleForCognition) throw new SourceEvidenceStateCorrupt();
      const locatorJson = this.repository.findSpanNativeLocator(ref.evidenceSpanId);
      let nativeLocator: SourceSpanNativeLocator | null = null;
      if (locatorJson !== null) {
        const parsed = SourceSpanNativeLocatorSchema.safeParse(JSON.parse(locatorJson));
        if (!parsed.success) throw new SourceEvidenceStateCorrupt();
        nativeLocator = parsed.data;
      }
      spans.push({
        evidenceSpanId: view.evidenceSpanId,
        sourceRevisionId: view.sourceRevisionId,
        sourceId: view.sourceId,
        revisionSeq: view.revisionSeq,
        role: view.role,
        startUtf8Byte: view.startUtf8Byte,
        endUtf8Byte: view.endUtf8Byte,
        quoteSha256: view.quoteSha256,
        lineStart: view.lineStart,
        lineEnd: view.lineEnd,
        quote: view.quote,
        nativeLocator,
      });
    }
    return { spans, omittedCount };
  }

  /** The preview-time counterpart of exportEvidenceSpans: exact counts and a quote-byte floor without reading any payload. */
  measureExportEvidenceSpans(input: {
    readonly refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[];
  }): { readonly spanCount: number; readonly quoteBytes: number; readonly omittedCount: number } {
    if (
      input.refs.length > EXPORT_SPAN_READ_MAX_REFS ||
      input.refs.some((ref) => ref.evidenceSpanId.length === 0 || ref.sourceRevisionId.length === 0)
    ) {
      throw new SourceEvidenceReadInvalid(`export span reads are bounded at ${EXPORT_SPAN_READ_MAX_REFS} refs`);
    }
    const joins = new Map(
      this.repository
        .findSpanJoinsByIds(input.refs.map((ref) => ref.evidenceSpanId))
        .map((join) => [join.evidenceSpanId, join] as const),
    );
    let spanCount = 0;
    let quoteBytes = 0;
    let omittedCount = 0;
    for (const ref of input.refs) {
      const join = joins.get(ref.evidenceSpanId);
      if (
        join === undefined ||
        join.sourceRevisionId !== ref.sourceRevisionId ||
        !this.exportSpanEligible(join)
      ) {
        omittedCount += 1;
        continue;
      }
      spanCount += 1;
      quoteBytes += join.endUtf8Byte - join.startUtf8Byte;
    }
    return { spanCount, quoteBytes, omittedCount };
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
      const missing: Array<{
        evidenceId: string;
        startUtf8Byte: number;
        endUtf8Byte: number;
        quoteSha256: string;
        lineStart: number;
        lineEnd: number;
        createdAtMs: number;
      }> = [];
      const createdAtMs = Date.now();
      for (const boundary of paragraphBoundaries(content.payload)) {
        const key = `${boundary.startByte}:${boundary.endByte}`;
        if (existing.has(key)) continue;
        const bytes = content.payload.subarray(boundary.startByte, boundary.endByte);
        missing.push({
          evidenceId: evidence.evidenceId,
          startUtf8Byte: boundary.startByte,
          endUtf8Byte: boundary.endByte,
          quoteSha256: digest(bytes),
          lineStart: boundary.lineStart,
          lineEnd: boundary.lineEnd,
          createdAtMs,
        });
      }
      for (const span of this.repository.insertEvidenceSpans(missing)) {
        existing.set(`${span.startUtf8Byte}:${span.endUtf8Byte}`, span);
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

  async resolveExactQuote(input: { quote: string }): Promise<ExactQuoteResolution> {
    const scalarLength = unicodeScalarLength(input.quote);
    if (scalarLength === null || scalarLength < 3) throw new ExactQuoteTooShort();
    const resolution = this.exactQuoteReadTail
      .then(() => {
        const nowMs = performance.now();
        if (nowMs < this.exactQuoteTimerTurnDeadlineMs) return scheduler.yield();
        // better-sqlite3 is synchronous. A bounded timer turn keeps a burst of
        // exact-quote reads responsive to actual query cost rather than a
        // machine-dependent request count, while preserving owner order.
        this.exactQuoteTimerTurnDeadlineMs = nowMs + EXACT_QUOTE_TIMER_TURN_BUDGET_MS;
        return scheduler.wait(0);
      })
      .then(() => this.resolveExactQuoteNow(input.quote));
    this.exactQuoteReadTail = resolution.then(() => undefined, () => undefined);
    return resolution;
  }

  private resolveExactQuoteNow(quote: string): ExactQuoteResolution {
    const readiness = this.repository.exactQuoteIndex.readiness();
    if (readiness !== 'CURRENT') throw new ExactQuoteIndexUnavailable(readiness);
    return this.repository.transact(() => {
      const needle = Buffer.from(quote, 'utf8');
      const quoteSha256 = digest(needle);
      const occurrences: Array<{ evidenceId: string; offset: number }> = [];
      for (const candidate of this.repository.exactQuoteIndex.findCandidates(quote)) {
        if (this.deletionBarriers.deletionBarrierFor('source', candidate.sourceId) !== null) continue;
        let offset = candidate.payload.indexOf(needle);
        while (offset >= 0 && occurrences.length < 2) {
          occurrences.push({ evidenceId: candidate.evidenceId, offset });
          offset = candidate.payload.indexOf(needle, offset + 1);
        }
        if (occurrences.length > 1) return { outcome: 'AMBIGUOUS' };
      }
      const occurrence = occurrences[0];
      if (occurrence === undefined) return { outcome: 'NOT_FOUND' };
      const spanLocation = {
        evidenceId: occurrence.evidenceId,
        startUtf8Byte: occurrence.offset,
        endUtf8Byte: occurrence.offset + needle.byteLength,
        quoteSha256,
      };
      let join = this.repository.findSpanJoinAt(spanLocation);
      if (join === null) {
        const span = this.repository.insertEvidenceSpans([{
          ...spanLocation,
          lineStart: null,
          lineEnd: null,
          createdAtMs: Date.now(),
        }])[0]!;
        join = this.repository.findSpanJoinsByIds([span.evidenceSpanId])[0] ?? null;
      }
      const view = join === null ? undefined : this.view(join);
      if (view === undefined || !view.eligibleForCognition || view.quote !== quote) {
        throw new SourceEvidenceStateCorrupt();
      }
      return { outcome: 'UNIQUE', span: view };
    });
  }

  findLatestRoleSpan(role: 'AGENT_GENERATED'): EvidenceSpanView | null {
    const join = this.repository.findLatestSpanJoinByRole(role);
    return join === null ? null : this.view(join);
  }

  findSourceDeletionTarget(sourceId: string): SourceDeletionIdentity | null {
    const source = this.repository.findSourceById(sourceId);
    return source?.lifecycleState === 'ACTIVE'
      ? {
          sourceId: source.sourceId,
          sourceGeneration: source.sourceGeneration,
          displayName: this.repository.findSourceOrganization(sourceId)?.displayName ?? null,
        }
      : null;
  }

  markSourceDeletePending(sourceId: string, expectedGeneration: number): SourceDeletionIdentity {
    if (!this.repository.markSourceDeletePending(sourceId, expectedGeneration)) {
      throw new SourceEvidenceStateCorrupt();
    }
    const source = this.repository.findSourceById(sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    return {
      sourceId,
      sourceGeneration: source.sourceGeneration,
      displayName: this.repository.findSourceOrganization(sourceId)?.displayName ?? null,
    };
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

  /** The synchronous owner mutation watermark the export cut freezes (P2-01E). */
  sourceMutationWatermark(): number {
    return this.repository.sourceMutationWatermark();
  }

  private views(joins: readonly EvidenceSpanJoin[]): EvidenceSpanView[] {
    const contents = new Map<string, { sha256: string; payload: Buffer } | null>();
    const barriers = new Map<string, ReturnType<DeletionBarrierPort['deletionBarrierFor']>>();
    return joins.map((join) => {
      if (!contents.has(join.contentId)) {
        contents.set(join.contentId, this.repository.readContentObject(join.contentId));
      }
      if (!barriers.has(join.sourceId)) {
        barriers.set(join.sourceId, this.deletionBarriers.deletionBarrierFor('source', join.sourceId));
      }
      return this.view(join, contents.get(join.contentId) ?? null, barriers.get(join.sourceId) ?? null);
    });
  }

  private view(
    join: EvidenceSpanJoin,
    content = this.repository.readContentObject(join.contentId),
    barrier = this.deletionBarriers.deletionBarrierFor('source', join.sourceId),
  ): EvidenceSpanView {
    const readable = join.lifecycleState === 'ACTIVE' && content !== null;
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

  private folderName(value: string): string {
    const name = value.trim();
    if (name.length === 0 || Buffer.byteLength(name, 'utf8') > 512) {
      throw new SourceFolderConflict('Source folder and display names must be 1—512 UTF-8 bytes');
    }
    return name;
  }

  private requireConfigurationStore(): ConfigurationStore {
    if (this.configurationStore === null) throw new ConfigurationStoreMissing();
    return this.configurationStore;
  }
}
