import { createHash } from 'node:crypto';
import {
  sourceDeletionBarrierKey,
  sourceTargetKey,
} from '../data-lifecycle/data-lifecycle-contract.js';
import type { ConversationIdentity } from '../connector-turn/connector-turn-contract.js';
import type {
  LifecycleOperation,
  ParticipantResult,
  SourceDeletionTarget,
} from '../data-lifecycle/data-lifecycle.js';
import {
  CaptureConversationCommandSchema,
  EvidenceReadRequestSchema,
  FILE_MAX_SIZE_MIB_DEFAULT,
  FILE_MAX_SIZE_MIB_KEY,
  FILE_MAX_SIZE_MIB_MAX,
  FILE_MAX_SIZE_MIB_MIN,
  IngestManualFileCommandSchema,
  type CaptureConversationCommand,
  type ConfigurationStore,
  type ConversationStreamWindow,
  type ConversationStreamWindowTurn,
  type DeletionBarrierPort,
  type EvidenceBundle,
  type EvidenceContentJoin,
  type EvidenceReadRequest,
  type EvidenceRecord,
  type EvidenceSpanJoin,
  type EvidenceSpanRecord,
  type EvidenceSpanView,
  type FileDistillationWindow,
  type FileImportTransformCode,
  type FileSourceRecord,
  type ImportOperationRecord,
  type IngestManualFileCommand,
  type SourceCommitResult,
  type SourceDistillationContext,
  type SourceFileImportCommit,
  type SourceRecord,
  type SourceRevisionRecord,
  type StreamWindowRevision,
} from './source-evidence-contract.js';

export class SourceEvidenceStateCorrupt extends Error {
  readonly code = 'SOURCE_EVIDENCE_STATE_CORRUPT';

  constructor() {
    super('The authoritative SourceEvidence state is missing or invalid');
    this.name = 'SourceEvidenceStateCorrupt';
  }
}

export class SourceEvidenceTurnDeleted extends Error {
  readonly code = 'SOURCE_EVIDENCE_TURN_DELETED';

  constructor() {
    super('The canonical ConnectorTurn has a deletion tombstone');
    this.name = 'SourceEvidenceTurnDeleted';
  }
}

export class SourceEvidenceSequenceInvalid extends Error {
  readonly code = 'SOURCE_EVIDENCE_SEQUENCE_INVALID';

  constructor(detail: string) {
    super(`SourceEvidence event sequence is invalid: ${detail}`);
    this.name = 'SourceEvidenceSequenceInvalid';
  }
}

export class SourceEvidenceEventConflict extends Error {
  readonly code = 'SOURCE_EVENT_CONFLICT';

  constructor() {
    super('The SourceEvidence event identity is already owned by different facts');
    this.name = 'SourceEvidenceEventConflict';
  }
}

export class SourceEvidenceReadInvalid extends Error {
  readonly code = 'SOURCE_EVIDENCE_READ_INVALID';

  constructor(detail: string) {
    super(`The SourceEvidence read request is invalid: ${detail}`);
    this.name = 'SourceEvidenceReadInvalid';
  }
}

/** The same importRequestId arrived with different facts. */
export class SourceFileImportConflict extends Error {
  readonly code = 'IMPORT_REQUEST_CONFLICT';

  constructor() {
    super('The importRequestId is already owned by a different import');
    this.name = 'SourceFileImportConflict';
  }
}

/** A retained import request refers to a Source the user has since deleted. */
export class SourceFileImportDeleted extends Error {
  readonly code = 'SOURCE_FILE_IMPORT_DELETED';

  constructor() {
    super('The source created by this importRequestId was deleted');
    this.name = 'SourceFileImportDeleted';
  }
}

/** A typed configuration value outside its registered range. */
export class ConfigurationValueInvalid extends Error {
  readonly code = 'CONFIGURATION_VALUE_INVALID';

  constructor(readonly key: string, detail: string) {
    super(`Configuration value for ${key} is invalid: ${detail}`);
    this.name = 'ConfigurationValueInvalid';
  }
}

/** Configuration write attempted without its storage seam wired. */
export class ConfigurationStoreMissing extends Error {
  readonly code = 'CONFIGURATION_STORE_MISSING';

  constructor() {
    super('The configuration storage seam is not wired for this SourceEvidence');
    this.name = 'ConfigurationStoreMissing';
  }
}

export type {
  ConfigurationRevisionRecord,
  ConfigurationStore,
  StoredConfigurationValue,
} from './source-evidence-contract.js';

/** Opaque lineage key of one import operation (never the file path). */
export function fileSourceKey(importOperationId: string): string {
  return `file\u0000${importOperationId}`;
}

/** The committed identity an importRequestId owns after a successful import. */
export function fileImportIdentityKey(importRequestId: string): string {
  return `file\u0000${importRequestId}`;
}

export interface FileMaxSizeMiBView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

/** Minimal deletion barrier for a manual import replay; never contains file bytes. */
interface DeletedFileImportRequestRecord {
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

interface ParagraphBoundary {
  readonly startByte: number;
  readonly endByte: number;
  readonly lineStart: number;
  readonly lineEnd: number;
}

/**
 * Paragraph spans on blank-line boundaries (\n\n or \r\n\r\n), computed
 * on the canonical text without rewriting any byte. Empty paragraphs never
 * produce a span.
 */
function paragraphBoundaries(text: string): ParagraphBoundary[] {
  const boundaries: ParagraphBoundary[] = [];
  const separator = /\r\n\r\n|\n\n/g;
  let charStart = 0;
  let byteStart = 0;
  let lineStart = 1;
  let match: RegExpExecArray | null;
  const push = (byteEnd: number, lineEnd: number): void => {
    if (byteEnd > byteStart) {
      boundaries.push({ startByte: byteStart, endByte: byteEnd, lineStart, lineEnd });
    }
  };
  while ((match = separator.exec(text)) !== null) {
    const segment = text.slice(charStart, match.index);
    const byteEnd = byteStart + Buffer.byteLength(segment, 'utf8');
    const lineEnd = lineStart + segment.split('\n').length - 1;
    push(byteEnd, lineEnd);
    charStart = match.index + match[0].length;
    byteStart = byteEnd + Buffer.byteLength(match[0], 'utf8');
    lineStart = lineEnd + (match[0].match(/\n/g)?.length ?? 0);
  }
  const tail = text.slice(charStart);
  const byteEnd = byteStart + Buffer.byteLength(tail, 'utf8');
  push(byteEnd, lineStart + tail.split('\n').length - 1);
  return boundaries;
}

/**
 * SourceEvidence: the authoritative store of Project-safe Sources,
 * SourceRevisions, Evidence and exact UTF-8 EvidenceSpans. One canonical
 * ConnectorTurn is one AGENT_CONVERSATION Source; the public write entry is
 * captureConversation, and reads go through the three EvidenceReadRequest
 * modes. After a deletion, a genuinely new turn enters its own Source
 * identity — never the tombstoned turn generation.
 */
export class SourceEvidence {
  readonly participantId = 'source-evidence';

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
    private readonly configurationStore: ConfigurationStore | null = null,
  ) {}

  /** The file.max_size_mib view: saved override, effective value and revision. */
  fileMaxSizeMiB(): FileMaxSizeMiBView {
    const store = this.requireConfigurationStore();
    const saved = store.readValue(FILE_MAX_SIZE_MIB_KEY);
    if (saved === null) {
      return {
        savedValue: null,
        effectiveValue: FILE_MAX_SIZE_MIB_DEFAULT,
        revision: 0,
        updatedAtMs: null,
      };
    }
    const parsed: unknown = JSON.parse(saved.valueJson);
    if (parsed === null) {
      return {
        savedValue: null,
        effectiveValue: FILE_MAX_SIZE_MIB_DEFAULT,
        revision: saved.revision,
        updatedAtMs: saved.updatedAtMs,
      };
    }
    if (!Number.isInteger(parsed)) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      savedValue: parsed as number,
      effectiveValue: parsed as number,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  /** HOT effective value consumed by the import path. */
  currentFileMaxSizeMiB(): number {
    return this.fileMaxSizeMiB().effectiveValue;
  }

  /** Owner typed command: validates and persists the single-file ceiling. */
  configureFileMaxSizeMiB(valueMiB: number, expectedRevision: number): number {
    if (
      !Number.isInteger(valueMiB) ||
      valueMiB < FILE_MAX_SIZE_MIB_MIN ||
      valueMiB > FILE_MAX_SIZE_MIB_MAX
    ) {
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

  /** One atomic configuration transaction (batch changes commit together). */
  transactConfiguration<T>(operation: () => T): T {
    return this.requireConfigurationStore().transact(operation);
  }

  /** Content-free rejected receipt for a failed file.max_size_mib attempt. */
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

  /** Content-free revision history of the file.max_size_mib key. */
  fileMaxSizeRevisionHistory() {
    return this.requireConfigurationStore().listRevisions(FILE_MAX_SIZE_MIB_KEY);
  }

  /** Owner typed command: removes the override so the default applies again. */
  resetFileMaxSizeMiB(expectedRevision: number): number {
    return this.requireConfigurationStore().resetValue({
      key: FILE_MAX_SIZE_MIB_KEY,
      expectedRevision,
      applyMode: 'HOT',
    });
  }

  private requireConfigurationStore(): ConfigurationStore {
    if (this.configurationStore === null) {
      throw new ConfigurationStoreMissing();
    }
    return this.configurationStore;
  }

  /**
   * Captures one accepted conversation event as SourceRevision + Evidence +
   * canonical full-body span. The Project is the capture-time fact carried
   * by the command; replay of the same event identity returns the same
   * Evidence identity.
   */
  captureConversation(rawCommand: CaptureConversationCommand): SourceCommitResult {
    const parsed = CaptureConversationCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new SourceEvidenceSequenceInvalid(
        parsed.error.issues.map((issue) => issue.message).join('; '),
      );
    }
    const input = parsed.data;
    const computedPayloadSha256 = `sha256:${createHash('sha256')
      .update(input.payload, 'utf8')
      .digest('hex')}`;
    if (computedPayloadSha256 !== input.payloadSha256) {
      throw new SourceEvidenceStateCorrupt();
    }

    const sourceKey = sourceTargetKey(input);
    return this.repository.transact(() => {
      const barrier = this.deletionBarriers.deletionBarrierFor('source', sourceKey);
      if (barrier !== null) {
        // Turn identity is canonical. A new conversation must have a new turn;
        // no source generation may resurrect this exact tombstoned target.
        throw new SourceEvidenceTurnDeleted();
      }

      let source = this.repository.findConversationSource(sourceKey);
      const existing = this.repository.findRevisionByIdentity(input.eventIdentityKey);
      if (existing !== null) {
        if (
          source === null ||
          existing.sourceId !== source.sourceId ||
          existing.turnId !== input.turnId ||
          existing.acceptanceSeq !== input.acceptanceSeq ||
          existing.revisionKind !== input.eventKind ||
          existing.nativeTurnId !== input.nativeTurnId ||
          existing.stopCycle !== input.stopCycle ||
          existing.stopHookActive !== input.stopHookActive ||
          this.verifiedContent(existing.contentId).payload !== input.payload
        ) {
          throw new SourceEvidenceEventConflict();
        }
        const evidence = this.repository.findEvidenceByRevision(existing.sourceRevisionId);
        const spans =
          evidence === null ? [] : this.repository.findSpansByEvidence(evidence.evidenceId);
        const span = spans[0];
        if (evidence === null || span === undefined || spans.length !== 1) {
          throw new SourceEvidenceStateCorrupt();
        }
        return {
          outcome: 'REPLAYED',
          sourceRevisionId: existing.sourceRevisionId,
          evidenceId: evidence.evidenceId,
          evidenceSpanId: span.evidenceSpanId,
          sourceGeneration: source.sourceGeneration,
        };
      }
      if (input.eventKind === 'USER_PROMPT_SUBMITTED') {
        if (source !== null && this.repository.hasUserFragment(source.sourceId)) {
          throw new SourceEvidenceSequenceInvalid('a turn can have only one user fragment');
        }
        source ??= this.repository.insertConversationSource({
          sourceKey,
          turnId: input.turnId,
          agentRegistrationId: input.agentRegistrationId,
          connectorInstallationId: input.connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId,
          projectId: input.projectId,
          projectStatus: 'RESOLVED',
          sourceGeneration: 1,
        });
      } else if (source === null || !this.repository.hasUserFragment(source.sourceId)) {
        throw new SourceEvidenceSequenceInvalid(
          'an assistant Stop requires a committed user fragment',
        );
      } else if (
        this.repository.findStopRevisionByCycle(source.sourceId, input.stopCycle as number) !== null
      ) {
        throw new SourceEvidenceEventConflict();
      }

      const existingContent = this.repository.findContentObjectByHash(computedPayloadSha256);
      let contentId: string;
      if (existingContent !== null) {
        if (this.verifiedContent(existingContent.contentId).payload !== input.payload) {
          throw new SourceEvidenceStateCorrupt();
        }
        contentId = existingContent.contentId;
      } else {
        contentId = this.repository.insertContentObject(computedPayloadSha256, input.payload);
      }

      const parent = this.repository.findLatestRevision(source.sourceId);
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: parent?.sourceRevisionId ?? null,
        // Received sequence is the source order. Commit/retry timing can never
        // reorder the conversation.
        revisionSeq: input.acceptanceSeq,
        projectId: input.projectId,
        revisionKind: input.eventKind,
        turnId: input.turnId,
        eventIdentityKey: input.eventIdentityKey,
        acceptanceSeq: input.acceptanceSeq,
        nativeTurnId: input.nativeTurnId,
        stopCycle: input.stopCycle,
        stopHookActive: input.stopHookActive,
        contentId,
        agentSessionGeneration: input.agentSessionGeneration,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        occurredAtMs: input.occurredAtMs,
        capturedAtMs: input.capturedAtMs,
        receivedAtMs: input.receivedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: input.eventKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'AGENT_GENERATED',
        fragmentOrdinal: 1,
        projectId: input.projectId,
        agentRegistrationId: input.agentRegistrationId,
      });
      const span = this.repository.insertEvidenceSpan({
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: Buffer.byteLength(input.payload, 'utf8'),
        quoteSha256: computedPayloadSha256,
        lineStart: 1,
        lineEnd: input.payload.split('\n').length,
      });
      return {
        outcome: 'COMMITTED',
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        sourceGeneration: source.sourceGeneration,
      };
    });
  }

  /**
   * Commits one manual file import: the operation-scoped grant already
   * exists (created by the application in the same transaction); the owner
   * writes the MANUAL_FILE Source, import operation, file facts, shared
   * content object, one revision, DOCUMENT evidence and the canonical +
   * paragraph spans. The path never enters this command.
   */
  ingestManualFile(rawCommand: IngestManualFileCommand): SourceFileImportCommit {
    const parsed = IngestManualFileCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new SourceEvidenceSequenceInvalid(
        parsed.error.issues.map((issue) => issue.message).join('; '),
      );
    }
    const input = parsed.data;
    const computedCanonicalSha256 = `sha256:${createHash('sha256')
      .update(input.canonicalText, 'utf8')
      .digest('hex')}`;
    if (
      computedCanonicalSha256 !== input.canonicalSha256 ||
      input.canonicalByteLength !== Buffer.byteLength(input.canonicalText, 'utf8')
    ) {
      throw new SourceEvidenceStateCorrupt();
    }

    return this.repository.transact(() => {
      if (this.repository.findImportByRequestId(input.importRequestId) !== null) {
        // The application answers replay before reaching this command; a
        // duplicate here means the operation identity was fabricated.
        throw new SourceFileImportConflict();
      }
      const source = this.repository.insertManualFileSource({
        sourceKey: fileSourceKey(input.importOperationId),
        projectId: input.projectId,
        importOperationId: input.importOperationId,
        importRequestId: input.importRequestId,
        permissionId: input.permissionId,
        mode: input.mode,
        userId: input.userId,
        originalSha256: input.originalSha256,
        originalByteLength: input.originalByteLength,
        canonicalSha256: input.canonicalSha256,
        canonicalByteLength: input.canonicalByteLength,
        transformCode: input.transformCode,
      });

      const existingContent = this.repository.findContentObjectByHash(input.canonicalSha256);
      let contentId: string;
      if (existingContent !== null) {
        if (this.verifiedContent(existingContent.contentId).payload !== input.canonicalText) {
          throw new SourceEvidenceStateCorrupt();
        }
        contentId = existingContent.contentId;
      } else {
        contentId = this.repository.insertContentObject(input.canonicalSha256, input.canonicalText);
      }

      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: null,
        revisionSeq: 1,
        projectId: input.projectId,
        revisionKind: 'MANUAL_FILE_IMPORTED',
        turnId: null,
        eventIdentityKey: fileImportIdentityKey(input.importRequestId),
        acceptanceSeq: 1,
        nativeTurnId: null,
        stopCycle: null,
        stopHookActive: null,
        contentId,
        agentSessionGeneration: null,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: 0,
        occurredAtMs: null,
        capturedAtMs: null,
        receivedAtMs: input.receivedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: 'DOCUMENT',
        fragmentOrdinal: 1,
        projectId: input.projectId,
        agentRegistrationId: null,
      });

      const canonicalText = input.canonicalText;
      const canonicalByteLength = input.canonicalByteLength;
      const lineCount = canonicalText.split('\n').length;
      const insertSpan = (span: {
        startByte: number;
        endByte: number;
        lineStart: number;
        lineEnd: number;
      }): EvidenceSpanRecord => {
        const quote = Buffer.from(canonicalText, 'utf8').subarray(span.startByte, span.endByte);
        return this.repository.insertEvidenceSpan({
          evidenceId: evidence.evidenceId,
          startUtf8Byte: span.startByte,
          endUtf8Byte: span.endByte,
          quoteSha256: `sha256:${createHash('sha256').update(quote).digest('hex')}`,
          lineStart: span.lineStart,
          lineEnd: span.lineEnd,
        });
      };
      // The canonical full-body span always comes first; paragraph spans
      // follow on blank-line boundaries. A paragraph covering the whole text
      // is the canonical span itself and is never duplicated.
      const canonicalSpan = insertSpan({
        startByte: 0,
        endByte: canonicalByteLength,
        lineStart: 1,
        lineEnd: lineCount,
      });
      for (const paragraph of paragraphBoundaries(canonicalText)) {
        if (paragraph.startByte === 0 && paragraph.endByte === canonicalByteLength) {
          continue;
        }
        insertSpan(paragraph);
      }
      return {
        outcome: 'COMMITTED',
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: canonicalSpan.evidenceSpanId,
      };
    });
  }

  /**
   * Answers a replayed importRequestId: the same facts return the original
   * Source identity; any disagreement is a conflict, never a second import.
   */
  replayManualFileImport(input: {
    importRequestId: string;
    projectId: string;
    userId: string;
    mode: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL';
    originalSha256: string;
  }): SourceFileImportCommit {
    const operation = this.repository.findImportByRequestId(input.importRequestId);
    if (operation === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    if (
      operation.projectId !== input.projectId ||
      operation.userId !== input.userId ||
      operation.mode !== input.mode ||
      operation.originalSha256 !== input.originalSha256
    ) {
      throw new SourceFileImportConflict();
    }
    // The operation receipt remains as idempotency/audit metadata after the
    // Source body is physically erased. It must not turn a deleted replay
    // into an internal-corruption error or enqueue fresh distillation work.
    if (!this.sourceIdReadable(operation.sourceId)) {
      throw new SourceFileImportDeleted();
    }
    const revision = this.repository.findRevisionByIdentity(
      fileImportIdentityKey(input.importRequestId),
    );
    const evidence =
      revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const spans =
      evidence === null ? [] : this.repository.findSpansByEvidence(evidence.evidenceId);
    const canonicalSpan = spans.find(
      (span) => span.startUtf8Byte === 0,
    );
    if (revision === null || evidence === null || canonicalSpan === undefined) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      outcome: 'REPLAYED',
      sourceId: operation.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceId: evidence.evidenceId,
      evidenceSpanId: canonicalSpan.evidenceSpanId,
    };
  }

  /** Public single-source read used by import results and later read models. */
  findSourceById(sourceId: string): SourceRecord | null {
    const source = this.repository.findSourceById(sourceId);
    return source !== null && this.sourceReadable(source) ? source : null;
  }

  /** The committed import operation behind one importRequestId, if any. */
  findImportByRequestId(importRequestId: string): ImportOperationRecord | null {
    return this.repository.findImportByRequestId(importRequestId);
  }

  /** Rejects a late retry of the exact manual import the user has deleted. */
  assertManualFileImportRequestAvailable(input: {
    importRequestId: string;
    projectId: string;
    userId: string;
    originalSha256: string;
  }): void {
    const deleted = this.repository.findDeletedFileImportRequest(input.importRequestId);
    if (deleted === null) return;
    if (
      deleted.projectId !== input.projectId ||
      deleted.userId !== input.userId ||
      deleted.originalSha256 !== input.originalSha256
    ) {
      throw new SourceFileImportConflict();
    }
    throw new SourceFileImportDeleted();
  }

  /** File-specific facts of one MANUAL_FILE source. */
  findFileSource(sourceId: string): FileSourceRecord | null {
    return this.sourceIdReadable(sourceId) ? this.repository.findFileSource(sourceId) : null;
  }

  /**
   * Owner-checked source detail for the Control Center. The display model is
   * deliberately not trusted for the body: Project and every returned span
   * are re-read and byte-verified here at the SourceEvidence boundary.
   */
  inspectSource(sourceId: string, projectId: string, focusEvidenceSpanId?: string): {
    readonly source: SourceRecord;
    readonly latestRevision: SourceRevisionRecord;
    readonly spans: readonly EvidenceSpanView[];
    readonly focusedSpan: EvidenceSpanView | null;
  } | null {
    const source = this.repository.findSourceById(sourceId);
    if (source === null || source.projectId !== projectId || !this.sourceReadable(source)) return null;
    const latestRevision = this.repository.findLatestRevision(sourceId);
    if (latestRevision === null || latestRevision.projectId !== projectId) return null;
    const evidence = this.repository.findEvidenceByRevision(latestRevision.sourceRevisionId);
    if (evidence === null) return null;
    // A manual file has one canonical whole-document span plus paragraph
    // spans. The inspector reads the canonical span only, otherwise it would
    // render the same body twice. This remains an exact owner re-read.
    const fullest = this.repository.findSpansByEvidence(evidence.evidenceId)
      .sort((left, right) =>
        (right.endUtf8Byte - right.startUtf8Byte) - (left.endUtf8Byte - left.startUtf8Byte) ||
        left.evidenceSpanId.localeCompare(right.evidenceSpanId),
      )[0];
    if (fullest === undefined) return null;
    const spanIds = [fullest.evidenceSpanId];
    const spans = this.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: spanIds,
    }).spans;
    if (spans.length !== spanIds.length) return null;
    const focusedSpan = (() => {
      if (focusEvidenceSpanId === undefined) return null;
      const focused = this.read({
        mode: 'EXACT_SPANS',
        projectId,
        purpose: 'USER_INSPECTION',
        evidenceSpanIds: [focusEvidenceSpanId],
      }).spans[0];
      return focused?.sourceId === sourceId &&
        focused.sourceRevisionId === latestRevision.sourceRevisionId
        ? focused
        : null;
    })();
    // A requested focus is part of the navigation identity. Never replace a
    // missing/deleted/wrong-revision span with the whole document and pretend
    // the causal link succeeded.
    if (focusEvidenceSpanId !== undefined && focusedSpan === null) return null;
    return { source, latestRevision, spans, focusedSpan };
  }

  /**
   * Reads evidence through one of the three real modes. Every returned span
   * is re-verified byte-for-byte against its stored quote hash; evidence
   * from another Project is never returned, and unresolved legacy evidence
   * is readable for repair but flagged ineligible for Cognition/Context.
   */
  read(rawRequest: EvidenceReadRequest): EvidenceBundle {
    const parsed = EvidenceReadRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new SourceEvidenceReadInvalid(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    const request = parsed.data;
    switch (request.mode) {
      case 'EXACT_SPANS': {
        const joins = this.repository.findSpanJoinsByIds(request.evidenceSpanIds);
        const views = new Map(
          joins
            .filter(
              (join) =>
                (join.revisionProjectId === null || join.revisionProjectId === request.projectId) &&
                this.sourceIdReadable(join.sourceId),
            )
            .map((join) => [join.evidenceSpanId, this.verifiedSpanView(join)]),
        );
        return {
          spans: request.evidenceSpanIds.flatMap((spanId) => {
            const view = views.get(spanId);
            return view === undefined ? [] : [view];
          }),
        };
      }
      case 'AROUND_REVISION': {
        const target = this.repository.findRevisionById(request.sourceRevisionId);
        if (
          target === null ||
          (target.projectId !== null && target.projectId !== request.projectId) ||
          !this.sourceIdReadable(target.sourceId)
        ) {
          return { spans: [] };
        }
        const revisions = this.repository.findRevisionsInSeqRange(
          target.sourceId,
          Math.max(1, target.revisionSeq - request.window),
          target.revisionSeq + request.window,
        );
        return this.bundleForRevisions(revisions);
      }
      case 'AFTER_COVERAGE': {
        const source = this.repository.findSourceById(request.sourceId);
        if (
          source === null ||
          source.projectId !== request.projectId ||
          !this.sourceReadable(source)
        ) {
          return { spans: [] };
        }
        const revisions = this.repository.findRevisionsAfter(
          request.sourceId,
          request.afterRevisionSeq,
          request.limit,
        );
        return this.bundleForRevisions(revisions);
      }
    }
  }

  /**
   * The read-only stream window automatic coverage plans against (F1-06): the
   * stream's turns after the coverage cursor, each revision with every
   * byte-verified span. A trailing turn whose Stop exists but falls beyond
   * the read bound is dropped from this pass entirely — never split by a
   * read bound, and never mistaken for the open tail; the stream's latest
   * revision is always reported for tail detection.
   */
  readConversationStreamWindow(input: {
    projectId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): ConversationStreamWindow {
    if (input.limit < 1) {
      throw new SourceEvidenceReadInvalid('a stream window read requires a positive limit');
    }
    const revisions = this.repository.findStreamRevisionsAfter({
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
      projectId: input.projectId,
      afterAcceptanceSeq: input.afterAcceptanceSeq,
      limit: input.limit,
    });
    const latest = this.repository.findLatestStreamRevision({
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
      projectId: input.projectId,
    });
    const readableRevisions = revisions.filter((revision) => this.sourceIdReadable(revision.sourceId));
    const readableLatest = latest !== null && this.sourceIdReadable(latest.sourceId) ? latest : null;
    const spanJoins = this.repository.findSpanJoinsByRevisionIds(
      readableRevisions.map((revision) => revision.sourceRevisionId),
    );
    const spansByRevision = new Map<string, EvidenceSpanView[]>();
    for (const join of spanJoins) {
      const list = spansByRevision.get(join.sourceRevisionId) ?? [];
      list.push(this.verifiedSpanView(join));
      spansByRevision.set(join.sourceRevisionId, list);
    }
    for (const list of spansByRevision.values()) {
      list.sort((left, right) => left.startUtf8Byte - right.startUtf8Byte || right.endUtf8Byte - left.endUtf8Byte);
    }
    interface TurnBuilder {
      sourceId: string;
      complete: boolean;
      firstAcceptanceSeq: number;
      lastAcceptanceSeq: number;
      hasStopRow: boolean;
      revisions: StreamWindowRevision[];
    }
    const builders: TurnBuilder[] = [];
    for (const revision of readableRevisions) {
      const spans = spansByRevision.get(revision.sourceRevisionId) ?? [];
      const entry: StreamWindowRevision = {
        sourceRevisionId: revision.sourceRevisionId,
        sourceId: revision.sourceId,
        revisionKind: revision.revisionKind,
        acceptanceSeq: revision.acceptanceSeq,
        spans,
      };
      const last = builders.at(-1);
      if (last !== undefined && last.sourceId === revision.sourceId) {
        last.revisions.push(entry);
        last.lastAcceptanceSeq = revision.acceptanceSeq;
        last.hasStopRow =
          last.hasStopRow || revision.revisionKind === 'ASSISTANT_STOP_OBSERVED';
        continue;
      }
      builders.push({
        sourceId: revision.sourceId,
        complete: false,
        firstAcceptanceSeq: revision.acceptanceSeq,
        lastAcceptanceSeq: revision.acceptanceSeq,
        hasStopRow: revision.revisionKind === 'ASSISTANT_STOP_OBSERVED',
        revisions: [entry],
      });
    }
    const tailBuilder = builders.at(-1);
    if (tailBuilder !== undefined && !tailBuilder.hasStopRow) {
      if (this.repository.sourceHasStopRevision(tailBuilder.sourceId)) {
        // The turn's Stop exists but falls beyond the read bound: the turn is
        // dropped from this pass entirely — never split by a read bound, and
        // never mistaken for the open tail.
        builders.pop();
      }
    }
    const turns: ConversationStreamWindowTurn[] = builders.map((builder) => ({
      sourceId: builder.sourceId,
      complete: builder.hasStopRow,
      firstAcceptanceSeq: builder.firstAcceptanceSeq,
      lastAcceptanceSeq: builder.lastAcceptanceSeq,
      revisions: builder.revisions,
    }));
    return {
      turns,
      latestRevision:
        readableLatest === null
          ? null
          : {
              sourceRevisionId: readableLatest.sourceRevisionId,
              acceptanceSeq: readableLatest.acceptanceSeq,
              kind: readableLatest.revisionKind,
            },
    };
  }

  /**
   * Every byte-verified span of one file revision in canonical byte order
   * (F1-06 file distillation windows). Unresolved or foreign-Project files
   * read as nothing, exactly like the other modes.
   */
  readFileDistillationWindow(input: {
    projectId: string;
    sourceRevisionId: string;
  }): FileDistillationWindow | null {
    const revision = this.repository.findRevisionById(input.sourceRevisionId);
    if (
      revision === null ||
      revision.revisionKind !== 'MANUAL_FILE_IMPORTED' ||
      revision.projectId !== input.projectId ||
      !this.sourceIdReadable(revision.sourceId)
    ) {
      return null;
    }
    const joins = this.repository.findSpanJoinsByRevisionIds([revision.sourceRevisionId]);
    const spans = joins
      .map((join) => this.verifiedSpanView(join))
      .sort(
        (left, right) =>
          left.startUtf8Byte - right.startUtf8Byte || left.endUtf8Byte - right.endUtf8Byte,
      );
    const first = joins[0];
    if (first === undefined) {
      throw new SourceEvidenceStateCorrupt();
    }
    const content = this.verifiedContent(first.contentId);
    return {
      sourceRevisionId: revision.sourceRevisionId,
      sourceId: revision.sourceId,
      canonicalByteLength: Buffer.byteLength(content.payload, 'utf8'),
      spans,
    };
  }

  /**
   * Byte-verified paragraph sub-spans of one revision, created idempotently
   * on first need (the same owner pattern as exact-quote sub-spans). The
   * whole-text boundary is the canonical span and never duplicates. Chunking
   * only ever follows these existing span/paragraph boundaries — never an
   * arbitrary character cut.
   */
  ensureParagraphSpans(sourceRevisionId: string): EvidenceSpanView[] {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    if (revision === null) {
      throw new SourceEvidenceReadInvalid('paragraph spans require a known source revision');
    }
    if (!this.sourceIdReadable(revision.sourceId)) {
      return [];
    }
    const evidence = this.repository.findEvidenceByRevision(sourceRevisionId);
    if (evidence === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    const content = this.verifiedContent(revision.contentId);
    const totalBytes = Buffer.byteLength(content.payload, 'utf8');
    return this.repository.transact(() => {
      const existing = this.repository.findSpansByEvidence(evidence.evidenceId);
      const byBounds = new Map<string, EvidenceSpanRecord>(
        existing.map((span) => [`${span.startUtf8Byte}:${span.endUtf8Byte}`, span] as const),
      );
      const records: EvidenceSpanRecord[] = [];
      for (const boundary of paragraphBoundaries(content.payload)) {
        if (boundary.startByte === 0 && boundary.endByte === totalBytes) {
          continue;
        }
        const key = `${boundary.startByte}:${boundary.endByte}`;
        const found = byBounds.get(key);
        records.push(
          found ??
            this.repository.insertEvidenceSpan({
              evidenceId: evidence.evidenceId,
              startUtf8Byte: boundary.startByte,
              endUtf8Byte: boundary.endByte,
              quoteSha256: `sha256:${createHash('sha256')
                .update(Buffer.from(content.payload, 'utf8').subarray(boundary.startByte, boundary.endByte))
                .digest('hex')}`,
              lineStart: boundary.lineStart,
              lineEnd: boundary.lineEnd,
            }),
        );
      }
      const joins = this.repository.findSpanJoinsByRevisionIds([sourceRevisionId]);
      const wanted = new Set(records.map((record) => record.evidenceSpanId));
      return joins
        .filter((join) => wanted.has(join.evidenceSpanId))
        .map((join) => this.verifiedSpanView(join))
        .sort((left, right) => left.startUtf8Byte - right.startUtf8Byte);
    });
  }

  /**
   * The durable-subject facts of one revision (F1-06): the conversation
   * stream tuple or the file marker. Null when the revision is unknown or
   * its Project is unresolved — such content never forms a subject.
   */
  distillationSubjectForRevision(sourceRevisionId: string): SourceDistillationContext | null {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    if (revision === null || revision.projectId === null) {
      return null;
    }
    const source = this.repository.findSourceById(revision.sourceId);
    if (source === null || source.projectId === null || !this.sourceReadable(source)) {
      return null;
    }
    if (source.sourceKind === 'MANUAL_FILE') {
      return {
        sourceKind: 'MANUAL_FILE',
        projectId: revision.projectId,
        acceptanceSeq: revision.acceptanceSeq,
      };
    }
    return {
      sourceKind: 'AGENT_CONVERSATION',
      agentRegistrationId: source.agentRegistrationId,
      connectorInstallationId: source.connectorInstallationId,
      nativeSessionId: source.nativeSessionId,
      projectId: revision.projectId,
      acceptanceSeq: revision.acceptanceSeq,
    };
  }

  /**
   * Exact-quote target resolution for explicit cognition commands (F1-05).
   * byte/hash-verified sub-span of exactly the quoted bytes — created once
   * and then reused (the canonical full-body span is reused when the quote
   * covers it). Zero byte-level matches stay NOT_FOUND, two or more stay
   * AMBIGUOUS; a quote is never resolved across Projects or guessed.
   */
  resolveExactQuote(input: { projectId: string; quote: string }): ExactQuoteResolution {
    if (input.projectId.length === 0 || input.quote.length === 0) {
      throw new SourceEvidenceReadInvalid('exact-quote resolution requires a Project and a quote');
    }
    const quoteBytes = Buffer.from(input.quote, 'utf8');
    const matches = this.repository
      .findEvidenceJoinsContainingText(input.projectId, input.quote)
      .filter((join) => this.sourceIdReadable(join.sourceId))
      .map((join) => {
        const content = this.verifiedContent(join.contentId);
        const startByte = Buffer.from(content.payload, 'utf8').indexOf(quoteBytes);
        return { join, payload: content.payload, startByte };
      })
      .filter((match) => match.startByte >= 0);
    const [only, second] = matches;
    if (only === undefined) {
      return { outcome: 'NOT_FOUND' };
    }
    if (second !== undefined) {
      return { outcome: 'AMBIGUOUS' };
    }
    return this.repository.transact(() => {
      const endByte = only.startByte + quoteBytes.length;
      const quoteSha256 = `sha256:${createHash('sha256').update(quoteBytes).digest('hex')}`;
      const spans = this.repository.findSpansByEvidence(only.join.evidenceId);
      const existing = spans.find(
        (span) => span.startUtf8Byte === only.startByte && span.endUtf8Byte === endByte,
      );
      const payloadBytes = Buffer.from(only.payload, 'utf8');
      const prefixText = payloadBytes.subarray(0, only.startByte).toString('utf8');
      const lineStart = prefixText.split('\n').length;
      const lineEnd = lineStart + input.quote.split('\n').length - 1;
      const record =
        existing ??
        this.repository.insertEvidenceSpan({
          evidenceId: only.join.evidenceId,
          startUtf8Byte: only.startByte,
          endUtf8Byte: endByte,
          quoteSha256,
          lineStart,
          lineEnd,
        });
      if (record.quoteSha256 !== quoteSha256) {
        throw new SourceEvidenceStateCorrupt();
      }
      return {
        outcome: 'UNIQUE' as const,
        span: this.verifiedSpanView({
          evidenceSpanId: record.evidenceSpanId,
          evidenceId: only.join.evidenceId,
          sourceRevisionId: only.join.sourceRevisionId,
          sourceId: only.join.sourceId,
          revisionSeq: only.join.revisionSeq,
          fragmentOrdinal: only.join.fragmentOrdinal,
          role: only.join.role,
          occurredAtMs: only.join.occurredAtMs,
          capturedAtMs: only.join.capturedAtMs,
          receivedAtMs: only.join.receivedAtMs,
          revisionProjectId: only.join.revisionProjectId,
          contentId: only.join.contentId,
          startUtf8Byte: record.startUtf8Byte,
          endUtf8Byte: record.endUtf8Byte,
          quoteSha256: record.quoteSha256,
          lineStart: record.lineStart,
          lineEnd: record.lineEnd,
        }),
      };
    });
  }

  /**
   * The bounded most recent span of one role in the Project (F1-06 Hook
   * explicit-intent target level 3): acceptance-ordered, byte-verified.
   */
  findLatestRoleSpan(projectId: string, role: 'AGENT_GENERATED'): EvidenceSpanView | null {
    const join = this.repository.findLatestSpanJoinByRole(projectId, role);
    return join === null || !this.sourceIdReadable(join.sourceId)
      ? null
      : this.verifiedSpanView(join);
  }

  /** DataLifecycle resolution port: what a SOURCE_ID delete request needs. */
  findSourceDeletionTarget(sourceId: string): SourceDeletionTarget | null {
    const source = this.repository.findSourceById(sourceId);
    return source === null ? null : this.toSourceDeletionTarget(source);
  }

  /** Resolves a live conversation source for lifecycle restore without loading content. */
  findSourceDeletionTargetForConversation(
    conversation: ConversationIdentity,
  ): SourceDeletionTarget | null {
    const source = this.repository.findConversationSource(sourceTargetKey(conversation));
    return source === null ? null : this.toSourceDeletionTarget(source);
  }

  /**
   * Browser delete preview/confirmation resolution. This is deliberately a
   * metadata-only owner read: it verifies the Project without loading a
   * Source body or an Evidence quote.
   */
  findSourceDeletionTargetInProject(
    sourceId: string,
    projectId: string,
  ): SourceDeletionTarget | null {
    const source = this.repository.findSourceById(sourceId);
    return source === null || source.projectId !== projectId
      ? null
      : this.toSourceDeletionTarget(source);
  }

  /**
   * Resolves already-known exact EvidenceRef ids to their deletion-relevant
   * identity without loading a body or quote. Cognition uses this only while
   * a DELETE_SOURCE operation still owns the live Source rows, so an explicit
   * command received before target resolution cannot wait past deletion and
   * later revive the deleted source through a model call.
   *
   * A foreign Project is deliberately omitted. Legacy unresolved evidence is
   * retained as a dependency so its owning source can still invalidate work;
   * ordinary `read` performs the later eligibility decision and never admits
   * it into Cognition.
   */
  findEvidenceTargetRefs(input: {
    projectId: string;
    evidenceSpanIds: readonly string[];
  }): readonly {
    evidenceSpanId: string;
    sourceRevisionId: string;
    sourceId: string;
  }[] {
    const bySpanId = new Map(
      this.repository
        .findSpanJoinsByIds(input.evidenceSpanIds)
        .filter(
          (join) =>
            join.revisionProjectId === null || join.revisionProjectId === input.projectId,
        )
        .map((join) => [join.evidenceSpanId, join] as const),
    );
    return input.evidenceSpanIds.flatMap((evidenceSpanId) => {
      const join = bySpanId.get(evidenceSpanId);
      return join === undefined
        ? []
        : [{
            evidenceSpanId: join.evidenceSpanId,
            sourceRevisionId: join.sourceRevisionId,
            sourceId: join.sourceId,
          }];
    });
  }

  private toSourceDeletionTarget(source: SourceRecord): SourceDeletionTarget {
    const conversation: ConversationIdentity | null =
      source.sourceKind === 'AGENT_CONVERSATION' &&
      source.turnId !== null &&
      source.nativeTurnId !== null &&
      source.projectId !== null
        ? {
            turnId: source.turnId,
            agentRegistrationId: source.agentRegistrationId,
            connectorInstallationId: source.connectorInstallationId,
            nativeSessionId: source.nativeSessionId,
            nativeTurnId: source.nativeTurnId,
            projectId: source.projectId,
          }
        : null;
    return {
      sourceId: source.sourceId,
      sourceGeneration: source.sourceGeneration,
      projectId: source.projectId,
      conversation,
    };
  }

  /** Cognition's narrow deletion dependency read; never exposes source bodies. */
  listSourceRevisionIds(sourceId: string): readonly string[] {
    return this.repository.listSourceRevisionIds(sourceId);
  }

  findCommittedEvent(eventIdentityKey: string): SourceRevisionRecord | null {
    return this.repository.findRevisionByIdentity(eventIdentityKey);
  }

  /** Long-lived replay ownership after the short-lived Inbox receipt expires. */
  committedEventReplay(
    eventIdentityKey: string,
    eventKind: CaptureConversationCommand['eventKind'],
    stopHookActive: boolean | null,
    payload: string,
  ): CommittedEventReplay {
    const revision = this.repository.findRevisionByIdentity(eventIdentityKey);
    if (revision === null) {
      return { outcome: 'absent' };
    }
    if (revision.revisionKind !== eventKind || revision.stopHookActive !== stopHookActive) {
      return { outcome: 'conflict' };
    }
    if (!this.sourceIdReadable(revision.sourceId)) {
      return { outcome: 'absent' };
    }
    const committed = this.verifiedContent(revision.contentId);
    const replaySha256 = `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
    return committed.sha256 === replaySha256
      ? { outcome: 'match', stopCycle: revision.stopCycle }
      : { outcome: 'conflict' };
  }

  /** LifecycleParticipant: hard-delete everything up to the tombstoned generation. */
  supports(operation: LifecycleOperation): boolean {
    return operation.operationKind === 'DELETE_SOURCE';
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (operation.operationKind !== 'DELETE_SOURCE' || !this.supports(operation)) {
      throw new SourceEvidenceStateCorrupt();
    }
    if (operation.targetIdentityKind === 'LEGACY_UNSCOPED') {
      this.repository.deleteLegacySourcesUpToGeneration(
        operation.legacy.agentRegistrationId,
        operation.legacy.nativeSessionId,
        operation.sourceGeneration,
      );
      return { outcome: 'APPLIED' };
    }
    if (operation.targetIdentityKind === 'SOURCE_ID') {
      this.repository.recordDeletedFileImportRequestsForSource({
        sourceId: operation.sourceId,
        deletionGeneration: operation.deletionGeneration,
        deletedAtMs: Date.now(),
      });
      this.repository.deleteSourceByIdUpToGeneration(
        operation.sourceId,
        operation.sourceGeneration,
      );
      return { outcome: 'APPLIED' };
    }
    const conversation = operation.conversation;
    if (conversation === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    this.repository.deleteSourcesByKeyUpToGeneration(
      sourceTargetKey(conversation),
      operation.sourceGeneration,
    );
    return { outcome: 'APPLIED' };
  }

  /**
   * Tombstones are the authoritative deletion boundary. Every public content
   * read goes through this one predicate, using the same canonical barrier
   * key as DataLifecycle instead of the manual-file/source-key shortcut.
   */
  private sourceReadable(source: SourceRecord): boolean {
    return (
      this.deletionBarriers.deletionBarrierFor(
        'source',
        sourceDeletionBarrierKey(this.toSourceDeletionTarget(source)),
      ) === null
    );
  }

  private sourceIdReadable(sourceId: string): boolean {
    const source = this.repository.findSourceById(sourceId);
    return source !== null && this.sourceReadable(source);
  }

  private bundleForRevisions(revisions: readonly SourceRevisionRecord[]): EvidenceBundle {
    const readable = revisions.filter((revision) => this.sourceIdReadable(revision.sourceId));
    const joins = this.repository.findSpanJoinsByRevisionIds(
      readable.map((revision) => revision.sourceRevisionId),
    );
    return { spans: joins.map((join) => this.verifiedSpanView(join)) };
  }

  /**
   * Re-materializes the exact bytes a span addresses and proves them against
   * the stored quote hash. A span whose byte boundaries split a code point
   * or whose quote disagrees is corruption, never content.
   */
  private verifiedSpanView(join: EvidenceSpanJoin): EvidenceSpanView {
    const content = this.verifiedContent(join.contentId);
    const bytes = Buffer.from(content.payload, 'utf8');
    if (
      join.startUtf8Byte < 0 ||
      join.endUtf8Byte < join.startUtf8Byte ||
      join.endUtf8Byte > bytes.length
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    const isContinuationByte = (byte: number | undefined): boolean =>
      byte !== undefined && (byte & 0xc0) === 0x80;
    if (
      (join.startUtf8Byte < bytes.length && isContinuationByte(bytes[join.startUtf8Byte])) ||
      (join.endUtf8Byte < bytes.length && isContinuationByte(bytes[join.endUtf8Byte]))
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    const quote = bytes.subarray(join.startUtf8Byte, join.endUtf8Byte);
    const quoteSha256 = `sha256:${createHash('sha256').update(quote).digest('hex')}`;
    if (quoteSha256 !== join.quoteSha256) {
      throw new SourceEvidenceStateCorrupt();
    }
    const eligible = join.revisionProjectId !== null;
    return {
      evidenceSpanId: join.evidenceSpanId,
      evidenceId: join.evidenceId,
      sourceRevisionId: join.sourceRevisionId,
      sourceId: join.sourceId,
      revisionSeq: join.revisionSeq,
      fragmentOrdinal: join.fragmentOrdinal,
      role: join.role,
      projectId: join.revisionProjectId,
      occurredAtMs: join.occurredAtMs,
      capturedAtMs: join.capturedAtMs,
      receivedAtMs: join.receivedAtMs,
      startUtf8Byte: join.startUtf8Byte,
      endUtf8Byte: join.endUtf8Byte,
      quoteSha256: join.quoteSha256,
      lineStart: join.lineStart,
      lineEnd: join.lineEnd,
      quote: quote.toString('utf8'),
      eligibleForCognition: eligible,
      eligibleForContext: eligible,
    };
  }

  private verifiedContent(contentId: string): { sha256: string; payload: string } {
    const content = this.repository.readContentObject(contentId);
    if (content === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    const computedSha256 = `sha256:${createHash('sha256')
      .update(content.payload, 'utf8')
      .digest('hex')}`;
    if (computedSha256 !== content.sha256) {
      throw new SourceEvidenceStateCorrupt();
    }
    return content;
  }
}
