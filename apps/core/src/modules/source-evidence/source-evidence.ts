import { scheduler } from 'node:timers/promises';
import { type ConfigurationHistoryPageRequest, type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';
import { type AcceptabilityJudgmentV1, AcceptabilityJudgmentV1Schema } from './acceptability-judgment.js';
import { conversationStreamWindow } from './conversation-stream-window.js';
import { type NudgeFeedbackV1, NudgeFeedbackV1Schema } from './nudge-feedback.js';
import { type PairedComparisonJudgmentV1, PairedComparisonJudgmentV1Schema } from './paired-comparison-judgment.js';
import { SourceConnectorCapture } from './source-connector-capture.js';
import { SourceConversationHistory } from './source-conversation-history.js';
import { SourceDirectorySync } from './source-directory-bindings.js';
import {
  type ConversationStreamWindow,
  type DeletionBarrierPort,
  EVIDENCE_READ_MAX_SPANS,
  type EvidenceBundle,
  type EvidenceProvenanceProjection,
  type EvidenceReadRequest,
  EvidenceReadRequestSchema,
  type EvidenceSpanJoin,
  type EvidenceSpanView,
  EXPORT_SPAN_READ_MAX_REFS,
  type ExportEvidenceSpan,
  type ExportEvidenceSpanPage,
  FILE_MAX_SIZE_MIB_DEFAULT,
  FILE_MAX_SIZE_MIB_KEY,
  FILE_MAX_SIZE_MIB_MAX,
  FILE_MAX_SIZE_MIB_MIN,
  type FileDistillationWindow,
  type FileImportReceipt,
  type FileMaxSizeMiBView,
  type IngestFileCommand,
  type PreparedFileIngestion,
  type SourceDeletionIdentity,
  type SourceDistillationContext,
  type SourceFileImportCommit,
  type SourceFolderRecord,
  type SourceOrganizationRecord,
  type SourceRecord,
  type SourceRevisionRecord,
} from './source-evidence-contract.js';
import { SourceEvidenceDeletion } from './source-evidence-deletion.js';
import type {
  ExactQuoteCandidate,
  ExactQuoteResolution,
  SourceEvidenceRepository,
  SourceRepresentationRecord,
  SourceSpanCursor,
} from './source-evidence-persistence-contract.js';
import { deriveEvidenceProvenance } from './source-evidence-provenance.js';
import { evidenceSpanView, evidenceSpanViewFromQuote } from './source-evidence-span-view.js';
import {
  assertSourceFolderAncestry,
  ConfigurationStoreMissing,
  sourceDigest as digest,
  ExactQuoteIndexUnavailable,
  ExactQuoteTooShort,
  paragraphBoundaries,
  SourceEvidenceReadInvalid,
  SourceEvidenceStateCorrupt,
  SourceFileImportConflict,
  SourceFolderConflict,
  SourceOrganizationConflict,
  unicodeScalarLength,
} from './source-evidence-values.js';
import { SourceFileCommitService } from './source-file-commit-service.js';
import { bindFileImportTerminalResult } from './source-file-import-receipt.js';
import type { OfficeParsePort } from './source-parsers.js';
import { SourceRunFeedback } from './source-run-feedback.js';
import { type SourceSpanNativeLocator, SourceSpanNativeLocatorSchema } from './source-span-locators.js';
import { SourceWebCommitService } from './source-web-commit-service.js';
import type { TaskOutcomeFeedbackV1 } from './task-outcome-feedback.js';

const EXACT_QUOTE_TIMER_TURN_BUDGET_MS = 8;

/** Canonical Source, revision, content and exact-span owner for the global runtime. */
export class SourceEvidence {
  readonly participantName = 'SOURCE_CONTENT';
  readonly participantId = 'source-evidence';
  readonly connectorCapture: SourceConnectorCapture;
  readonly directorySync: SourceDirectorySync;
  readonly conversationHistory: SourceConversationHistory;
  readonly runFeedback: SourceRunFeedback;
  private readonly fileCommits: SourceFileCommitService;
  readonly web: SourceWebCommitService;
  private readonly deletion: SourceEvidenceDeletion;
  private exactQuoteReadTail: Promise<void> = Promise.resolve();
  private exactQuoteTimerTurn: Promise<void> | null = null;
  private exactQuoteTimerTurnDeadlineMs = performance.now() + EXACT_QUOTE_TIMER_TURN_BUDGET_MS;

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
    private readonly configurationStore: ConfigurationStore | null = null,
    officeParser: OfficeParsePort | null = null,
  ) {
    this.deletion = new SourceEvidenceDeletion(repository);
    this.connectorCapture = new SourceConnectorCapture(
      repository,
      (evidenceSpanIds) => this.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [...evidenceSpanIds] }).spans,
    );
    this.runFeedback = new SourceRunFeedback(repository);
    this.fileCommits = new SourceFileCommitService(repository, officeParser);
    this.web = new SourceWebCommitService(repository);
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
    if (saved === null || saved.valueJson === null) {
      return {
        savedValue: null,
        effectiveValue: FILE_MAX_SIZE_MIB_DEFAULT,
        revision: saved?.revision ?? 0,
        updatedAtMs: saved?.updatedAtMs ?? null,
      };
    }
    const value: unknown = JSON.parse(saved.valueJson);
    if (!Number.isInteger(value)) throw new SourceEvidenceStateCorrupt();
    return {
      savedValue: value as number,
      effectiveValue: value as number,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  currentFileMaxSizeMiB(): number {
    return this.fileMaxSizeMiB().effectiveValue;
  }

  private effectiveFileMaxSizeBytes(): number {
    const effectiveMiB = this.configurationStore === null ? FILE_MAX_SIZE_MIB_DEFAULT : this.currentFileMaxSizeMiB();
    return effectiveMiB * 1024 * 1024;
  }

  configureFileMaxSizeMiB(valueMiB: number, expectedRevision: number): number {
    if (!Number.isInteger(valueMiB) || valueMiB < FILE_MAX_SIZE_MIB_MIN || valueMiB > FILE_MAX_SIZE_MIB_MAX) {
      throw new ConfigurationValueInvalid(FILE_MAX_SIZE_MIB_KEY, `integer ${FILE_MAX_SIZE_MIB_MIN}-${FILE_MAX_SIZE_MIB_MAX} required`);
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

  recordRejectedFileMaxSizeRevision(expectedRevision: number, reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT'): void {
    this.requireConfigurationStore().recordRejectedRevision({
      key: FILE_MAX_SIZE_MIB_KEY,
      expectedRevision,
      applyMode: 'HOT',
      reasonCode,
    });
  }

  fileMaxSizeRevisionHistory(input: ConfigurationHistoryPageRequest) {
    return this.requireConfigurationStore().listRevisions(FILE_MAX_SIZE_MIB_KEY, input);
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
    // yield to the event loop before the bounded SQLite transaction begins.
    await scheduler.yield();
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

  createSourceFolder(input: { parentFolderId: string | null; displayName: string }): SourceFolderRecord {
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

  updateSourceFolder(input: { folderId: string; parentFolderId: string | null; displayName: string; expectedFolderRevision: number }): SourceFolderRecord {
    const displayName = this.folderName(input.displayName);
    return this.repository.transact(() => {
      const current = this.repository.findSourceFolder(input.folderId);
      if (current?.folderRevision !== input.expectedFolderRevision) throw new SourceFolderConflict();
      const folders = input.parentFolderId === null ? null : new Map(this.repository.listSourceFolders().map((folder) => [folder.folderId, folder]));
      const findFolder = (id: string) => (folders === null ? (id === current.folderId ? current : this.repository.findSourceFolder(id)) : folders.get(id));
      assertSourceFolderAncestry(input.folderId, findFolder);
      assertSourceFolderAncestry(input.parentFolderId, findFolder, input.folderId);
      const updated = this.repository.updateSourceFolder({ ...input, displayName, updatedAtMs: Date.now() });
      if (updated === null) throw new SourceFolderConflict();
      return updated;
    });
  }

  deleteSourceFolder(input: { folderId: string; expectedFolderRevision: number }): readonly SourceFolderRecord[] {
    return this.repository.transact(() => {
      const current = this.repository.findSourceFolder(input.folderId);
      if (current?.folderRevision !== input.expectedFolderRevision) throw new SourceFolderConflict();
      assertSourceFolderAncestry(input.folderId, (id) => (id === current.folderId ? current : this.repository.findSourceFolder(id)));
      const reparentedFolders = this.repository.deleteSourceFolder({
        ...input,
        parentFolderId: current.parentFolderId,
        updatedAtMs: Date.now(),
      });
      if (reparentedFolders === null) throw new SourceFolderConflict();
      return reparentedFolders;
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

  bindImportDistillationTerminalResult(importRequestId: string, operationId: string, terminalResult: string): void {
    bindFileImportTerminalResult(this.repository, importRequestId, operationId, terminalResult);
  }

  readSourceRecord(sourceId: string): SourceRecord | null {
    const source = this.repository.findSourceById(sourceId);
    if (source === null) return null;
    if (source.sourceKind === 'CAPABILITY_OUTPUT' && !this.repository.capabilityOutputAvailable(sourceId)) return null;
    if (source.sourceKind === 'WEB' && this.repository.findWebSourceReceiptBySourceId(sourceId, Date.now()) === null) return null;
    return source;
  }

  inspectSource(
    sourceId: string,
    input: {
      readonly focusEvidenceSpanId?: string;
      readonly after?: SourceSpanCursor;
      readonly limit?: number;
    } = {},
  ): {
    source: SourceRecord;
    latestRevision: SourceRevisionRecord | null;
    spans: readonly EvidenceSpanView[];
    evidenceSpanCount: number;
    nextSpanCursor: SourceSpanCursor | null;
    focusEvidenceSpanId: string | null;
  } | null {
    const source = this.readSourceRecord(sourceId);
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
    const nextSpanCursor =
      page.length > limit && last !== undefined
        ? {
            revisionSeq: last.revisionSeq,
            fragmentOrdinal: last.fragmentOrdinal,
            startUtf8Byte: last.startUtf8Byte,
            endUtf8Byte: last.endUtf8Byte,
            evidenceSpanId: last.evidenceSpanId,
          }
        : null;
    const focused = input.focusEvidenceSpanId === undefined ? null : (this.repository.findSpanJoinsByIds([input.focusEvidenceSpanId])[0] ?? null);
    const focusEvidenceSpanId = focused?.sourceId === sourceId ? focused.evidenceSpanId : null;
    const joins =
      focused !== null && focusEvidenceSpanId !== null && !selected.some((span) => span.evidenceSpanId === focusEvidenceSpanId)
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

  capabilityOutputInputRefs(sourceId: string) {
    return this.repository.capabilityOutputInputRefs(sourceId);
  }

  isSourceRevisionAvailable(sourceId: string, sourceRevisionId: string): boolean {
    return this.repository.isSourceRevisionAvailable(sourceId, sourceRevisionId);
  }

  read(rawRequest: EvidenceReadRequest): EvidenceBundle {
    const request = EvidenceReadRequestSchema.parse(rawRequest);
    let joins: EvidenceSpanJoin[];
    if (request.mode === 'EXACT_SPANS') {
      return this.repository.transact(() => {
        const requestedIds = [...new Set(request.evidenceSpanIds)];
        const joinedById = new Map<string, EvidenceSpanJoin>();
        for (let offset = 0; offset < requestedIds.length; offset += EVIDENCE_READ_MAX_SPANS) {
          for (const join of this.repository.findSpanJoinsByIds(requestedIds.slice(offset, offset + EVIDENCE_READ_MAX_SPANS))) {
            joinedById.set(join.evidenceSpanId, join);
          }
        }
        return { spans: this.views(requestedIds.flatMap((evidenceSpanId) => joinedById.get(evidenceSpanId) ?? [])) };
      });
    } else if (request.mode === 'AROUND_REVISION') {
      const anchor = this.repository.findRevisionById(request.sourceRevisionId);
      if (anchor === null) return { spans: [] };
      joins = this.repository.findSpanJoinsByRevisionIds(
        this.repository
          .findRevisionsInSeqRange(anchor.sourceId, Math.max(1, anchor.revisionSeq - request.window), anchor.revisionSeq + request.window)
          .map((revision) => revision.sourceRevisionId),
      );
    } else {
      joins = this.repository.findSpanJoinsByRevisionIds(
        this.repository.findRevisionsAfter(request.sourceId, request.afterRevisionSeq, request.limit).map((revision) => revision.sourceRevisionId),
      );
    }
    return { spans: this.views(joins) };
  }

  /**
   * Content-free P5 provenance fold owned by SourceEvidence. Existing source
   * identity is deliberately conservative: one native session or origin Run is
   * one group, while a file with no proven upstream lineage remains UNKNOWN.
   */
  evidenceProvenance(evidenceSpanIds: readonly string[]): EvidenceProvenanceProjection {
    return deriveEvidenceProvenance({
      evidenceSpanIds,
      readSpans: (ids) => this.read({ mode: 'EXACT_SPANS', purpose: 'AUTOMATIC_COVERAGE', evidenceSpanIds: [...ids] }).spans,
      findSource: (sourceId) => this.repository.findSourceById(sourceId),
      originRunIdForRevision: (sourceId, sourceRevisionId) => this.repository.userCommandOriginRunId(sourceId, sourceRevisionId),
      webProvenanceForSource: (sourceId) => this.repository.findWebSourceReceiptBySourceId(sourceId, Date.now()),
    });
  }

  readConversationStreamWindow(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): ConversationStreamWindow {
    return conversationStreamWindow({
      ...input,
      repository: this.repository,
      readSpans: (evidenceSpanIds) =>
        this.read({
          mode: 'EXACT_SPANS',
          purpose: 'AUTOMATIC_COVERAGE',
          evidenceSpanIds: [...evidenceSpanIds],
        }).spans,
    });
  }

  readFileDistillationWindow(sourceRevisionId: string): FileDistillationWindow | null {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    if (revision?.revisionKind !== 'FILE_IMPORTED' || revision.contentId === null) return null;
    const source = this.repository.findSourceById(revision.sourceId);
    if (source?.lifecycleState !== 'ACTIVE' || this.deletionBarriers.deletionBarrierFor('source', revision.sourceId) !== null) return null;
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
   * The human-readable export span read (P2-01E): resolves exact
   * (span, source revision) refs to byte-verified quotes with native
   * locators. Spans of an unreadable or deletion-barriered Source are
   * omitted and counted; the caller's cut fence turns that drift into STALE.
   */
  exportEvidenceSpans(input: { readonly refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[] }): ExportEvidenceSpanPage {
    if (input.refs.length > EXPORT_SPAN_READ_MAX_REFS || input.refs.some((ref) => ref.evidenceSpanId.length === 0 || ref.sourceRevisionId.length === 0)) {
      throw new SourceEvidenceReadInvalid(`export span reads are bounded at ${EXPORT_SPAN_READ_MAX_REFS} refs`);
    }
    const selection = this.selectExportEvidenceSpans(input.refs);
    const spans: ExportEvidenceSpan[] = [];
    const contents = new Map<string, { sha256: string; payload: Buffer } | null>();
    for (const join of selection.joins) {
      if (!contents.has(join.contentId)) contents.set(join.contentId, this.repository.readContentObject(join.contentId));
      const view = this.view(join, contents.get(join.contentId) ?? null);
      if (!view.eligibleForCognition) throw new SourceEvidenceStateCorrupt();
      const locatorJson = this.repository.findSpanNativeLocator(join.evidenceSpanId);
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
    return { spans, omittedCount: selection.omittedCount };
  }

  /** The preview-time counterpart of exportEvidenceSpans: exact counts and a quote-byte floor without reading any payload. */
  measureExportEvidenceSpans(input: { readonly refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[] }): {
    readonly spanCount: number;
    readonly quoteBytes: number;
    readonly omittedCount: number;
  } {
    if (input.refs.length > EXPORT_SPAN_READ_MAX_REFS || input.refs.some((ref) => ref.evidenceSpanId.length === 0 || ref.sourceRevisionId.length === 0)) {
      throw new SourceEvidenceReadInvalid(`export span reads are bounded at ${EXPORT_SPAN_READ_MAX_REFS} refs`);
    }
    const selection = this.selectExportEvidenceSpans(input.refs);
    let quoteBytes = 0;
    for (const join of selection.joins) {
      quoteBytes += join.endUtf8Byte - join.startUtf8Byte;
    }
    return { spanCount: selection.joins.length, quoteBytes, omittedCount: selection.omittedCount };
  }

  private selectExportEvidenceSpans(refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[]): {
    readonly joins: readonly EvidenceSpanJoin[];
    readonly omittedCount: number;
  } {
    const joinsById = new Map(this.repository.findSpanJoinsByIds(refs.map((ref) => ref.evidenceSpanId)).map((join) => [join.evidenceSpanId, join] as const));
    const candidates = refs.map((ref) => {
      const join = joinsById.get(ref.evidenceSpanId);
      return join?.sourceRevisionId === ref.sourceRevisionId ? join : null;
    });
    const contentIds = [...new Set(candidates.flatMap((join) => (join === null ? [] : [join.contentId])))];
    const existingContentIds = new Set(this.repository.readContentObjectMetadata(contentIds).map((content) => content.contentId));
    const barriers = new Map<string, ReturnType<DeletionBarrierPort['deletionBarrierFor']>>();
    const selected: EvidenceSpanJoin[] = [];
    let omittedCount = 0;
    for (const join of candidates) {
      if (join === null || join.lifecycleState !== 'ACTIVE' || !existingContentIds.has(join.contentId)) {
        omittedCount += 1;
        continue;
      }
      if (!barriers.has(join.sourceId)) barriers.set(join.sourceId, this.deletionBarriers.deletionBarrierFor('source', join.sourceId));
      if (barriers.get(join.sourceId) !== null) {
        omittedCount += 1;
        continue;
      }
      selected.push(join);
    }
    return { joins: selected, omittedCount };
  }

  ensureParagraphSpans(sourceRevisionId: string): EvidenceSpanView[] {
    return this.repository.transact(() => {
      const revision = this.repository.findRevisionById(sourceRevisionId);
      const evidence = revision === null ? null : this.repository.findEvidenceByRevision(sourceRevisionId);
      const source = revision === null ? null : this.repository.findSourceById(revision.sourceId);
      if (source?.lifecycleState !== 'ACTIVE' || this.deletionBarriers.deletionBarrierFor('source', source.sourceId) !== null) return [];
      const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObject(revision.contentId);
      if (revision === null || evidence === null || content === null) return [];
      const existing = new Map<string, import('./source-evidence-contract.js').EvidenceSpanRecord>(
        this.repository.findSpansByEvidence(evidence.evidenceId).map((span) => [`${span.startUtf8Byte}:${span.endUtf8Byte}`, span] as const),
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
        .sort((left, right) => left.startUtf8Byte - right.startUtf8Byte || left.endUtf8Byte - right.endUtf8Byte)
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
    )
      return null;
    const turn = this.repository.findConnectorTurnForRevision(sourceRevisionId);
    if (turn === null || turn.acceptanceSeq === null) return null;
    return {
      sourceKind: 'AGENT_CONVERSATION',
      agentRegistrationId: source.originAgentId,
      connectorInstallationId: source.connectorInstallationId,
      nativeSessionId: source.nativeSessionId,
      acceptanceSeq: turn.acceptanceSeq,
    };
  }

  async resolveExactQuote(input: { quote: string }): Promise<ExactQuoteResolution> {
    const scalarLength = unicodeScalarLength(input.quote);
    if (scalarLength === null || scalarLength < 3) throw new ExactQuoteTooShort();
    const resolution = this.exactQuoteReadTail.then(async () => {
      const nowMs = performance.now();
      if (this.exactQuoteTimerTurn !== null && nowMs >= this.exactQuoteTimerTurnDeadlineMs) {
        await this.exactQuoteTimerTurn;
      }
      if (this.exactQuoteTimerTurn === null) {
        // Bound uninterrupted reads to 8ms; a completed timer turn needs no second wait.
        this.exactQuoteTimerTurnDeadlineMs = performance.now() + EXACT_QUOTE_TIMER_TURN_BUDGET_MS;
        this.exactQuoteTimerTurn = scheduler.wait(0).then(() => {
          this.exactQuoteTimerTurn = null;
        });
      }
      return this.resolveExactQuoteNow(input.quote);
    });
    this.exactQuoteReadTail = resolution.then(
      () => undefined,
      () => undefined,
    );
    return resolution;
  }

  private resolveExactQuoteNow(quote: string): ExactQuoteResolution {
    const readiness = this.repository.exactQuoteIndex.readiness();
    if (readiness !== 'CURRENT') throw new ExactQuoteIndexUnavailable(readiness);
    return this.repository.transact(() => {
      const needle = Buffer.from(quote, 'utf8');
      const quoteSha256 = digest(needle);
      const occurrences: Array<{ candidate: ExactQuoteCandidate; offset: number }> = [];
      for (const candidate of this.repository.exactQuoteIndex.findCandidates(quote)) {
        if (this.deletionBarriers.deletionBarrierFor('source', candidate.sourceId) !== null) continue;
        let offset = candidate.content.payload.indexOf(needle);
        while (offset >= 0 && occurrences.length < 2) {
          occurrences.push({ candidate, offset });
          offset = candidate.content.payload.indexOf(needle, offset + 1);
        }
        if (occurrences.length > 1) return { outcome: 'AMBIGUOUS' };
      }
      const occurrence = occurrences[0];
      if (occurrence === undefined) return { outcome: 'NOT_FOUND' };
      const spanLocation = {
        evidenceId: occurrence.candidate.evidenceId,
        startUtf8Byte: occurrence.offset,
        endUtf8Byte: occurrence.offset + needle.byteLength,
        quoteSha256,
      };
      let join = this.repository.findSpanJoinAt(spanLocation);
      if (join === null) {
        const span = this.repository.insertEvidenceSpans([
          {
            ...spanLocation,
            lineStart: null,
            lineEnd: null,
            createdAtMs: Date.now(),
          },
        ])[0]!;
        join = this.repository.findSpanJoinsByIds([span.evidenceSpanId])[0] ?? null;
      }
      const view = join === null ? undefined : this.view(join, occurrence.candidate.content, null);
      if (view === undefined || !view.eligibleForCognition || view.quote !== quote) {
        throw new SourceEvidenceStateCorrupt();
      }
      return { outcome: 'UNIQUE', span: view };
    });
  }

  findLatestRoleSpan(role: 'AGENT_GENERATED'): EvidenceSpanView | null {
    const join = this.repository.findLatestSpanJoinByRole(role);
    return join === null ? null : this.views([join])[0]!;
  }

  findSourceDeletionTarget(sourceId: string): SourceDeletionIdentity | null {
    return this.deletion.findSourceDeletionTarget(sourceId);
  }

  markSourceDeletePending(sourceId: string, expectedGeneration: number): SourceDeletionIdentity {
    return this.deletion.markSourceDeletePending(sourceId, expectedGeneration);
  }

  removeSourceContent(sourceId: string, expectedGeneration: number): void {
    this.deletion.removeSourceContent(sourceId, expectedGeneration);
  }

  applySourceDeletion(operation: { readonly sourceId: string; readonly sourceGeneration: number }): boolean {
    return this.deletion.applySourceDeletion(operation);
  }

  /** Content-free accepted-order headers; the scanner checks DL before reading a body. */
  readEvolutionFeedbackHeaders(afterAcceptedSeq: number, limit = 100): ReturnType<SourceEvidenceRepository['readEvolutionFeedbackHeaders']> {
    return this.repository.readEvolutionFeedbackHeaders(afterAcceptedSeq, limit);
  }

  readEvolutionFeedbackHeader(commandId: string): ReturnType<SourceEvidenceRepository['readEvolutionFeedbackHeader']> {
    return this.repository.readEvolutionFeedbackHeader(commandId);
  }

  /** Exact authorised body read; only bounded labels and refs cross to EV. */
  readEvolutionFeedback(
    commandId: string,
  ): Pick<
    TaskOutcomeFeedbackV1,
    'feedbackId' | 'runIds' | 'primaryExposureId' | 'contextHelpfulness' | 'taskOutcome' | 'reasonCodes' | 'itemJudgments'
  > | null {
    return this.runFeedback.readEvolutionFeedback(commandId);
  }

  readEvolutionCorrection(commandId: string): string | null {
    return this.runFeedback.readEvolutionCorrection(commandId);
  }

  readPairedJudgment(sourceRevisionId: string): PairedComparisonJudgmentV1 | null {
    const payload = this.repository.readPairedJudgmentBody(sourceRevisionId);
    return payload === null ? null : PairedComparisonJudgmentV1Schema.parse(JSON.parse(payload.toString('utf8')));
  }

  readAcceptabilityJudgment(sourceRevisionId: string): AcceptabilityJudgmentV1 | null {
    const payload = this.repository.readAcceptabilityJudgmentBody(sourceRevisionId);
    return payload === null ? null : AcceptabilityJudgmentV1Schema.parse(JSON.parse(payload.toString('utf8')));
  }

  readNudgeFeedback(sourceRevisionId: string): NudgeFeedbackV1 | null {
    const payload = this.repository.readNudgeFeedbackBody(sourceRevisionId);
    return payload === null ? null : NudgeFeedbackV1Schema.parse(JSON.parse(payload.toString('utf8')));
  }

  listSourceRevisionIds(sourceId: string): readonly string[] {
    return this.repository.listSourceRevisionIds(sourceId);
  }

  /** The synchronous owner mutation watermark the export cut freezes (P2-01E). */
  sourceMutationWatermark(): number {
    return this.repository.sourceMutationWatermark();
  }

  private views(joins: readonly EvidenceSpanJoin[]): EvidenceSpanView[] {
    const ranges = new Map<string, number[]>();
    for (const join of joins) {
      let offsets = ranges.get(join.contentId);
      if (offsets === undefined) {
        offsets = [];
        ranges.set(join.contentId, offsets);
      }
      offsets.push(join.startUtf8Byte, join.endUtf8Byte);
    }
    const contents = new Map<string, { content: ReturnType<SourceEvidenceRepository['readContentQuotes']>; next: number }>();
    const barriers = new Map<string, ReturnType<DeletionBarrierPort['deletionBarrierFor']>>();
    return joins.map((join) => {
      let entry = contents.get(join.contentId);
      if (entry === undefined) {
        entry = { content: this.repository.readContentQuotes(join.contentId, ranges.get(join.contentId)!), next: 0 };
        contents.set(join.contentId, entry);
      }
      const index = entry.next++;
      if (!barriers.has(join.sourceId)) {
        barriers.set(join.sourceId, this.deletionBarriers.deletionBarrierFor('source', join.sourceId));
      }
      const barrier = barriers.get(join.sourceId) ?? null;
      const available = this.contentAvailable(join);
      let quote: Buffer | null = null;
      if (available && join.lifecycleState === 'ACTIVE' && entry.content !== null && barrier === null) {
        // Corrupt scalar payloads retain the original readable-content error.
        if (!Array.isArray(entry.content.payload.quotes)) throw new TypeError('content.payload.subarray is not a function');
        quote = entry.content.payload.quotes[index]!;
      }
      return evidenceSpanViewFromQuote(join, quote, barrier);
    });
  }

  private contentAvailable(join: EvidenceSpanJoin): boolean {
    const available = join.sourceKind !== 'CAPABILITY_OUTPUT' || this.repository.capabilityOutputAvailable(join.sourceId);
    return available && !(join.sourceKind === 'WEB' && this.repository.webSourceExpired(join.sourceId, Date.now()));
  }

  private view(
    join: EvidenceSpanJoin,
    content = this.repository.readContentObject(join.contentId),
    barrier = this.deletionBarriers.deletionBarrierFor('source', join.sourceId),
  ): EvidenceSpanView {
    return evidenceSpanView(join, this.contentAvailable(join) ? content : null, barrier);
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
