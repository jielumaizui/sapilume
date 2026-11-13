import { AgentConnectorNativeEventSchema } from '@sapilume/contracts/agent-connector-contract';
import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Conversation history contract (P2-01D Part 1): a ConversationHistoryReader
 * reports native per-Agent history as streams of ranges with an honest
 * per-range fidelity; the SourceEvidence owner persists the report and is the
 * only writer of the se_conversation_history_* / se_history_import_* tables.
 * Readers never write owner tables. Each real Agent reader ships inside its
 * adapter; preview/import is the only consumer of this port.
 */

export type ConversationHistoryStreamState = 'ACTIVE' | 'COMPLETED';

export type ConversationHistoryRangeFidelity = 'ORIGINAL_COMPLETE' | 'ORIGINAL_PARTIAL' | 'COMPRESSED' | 'UNAVAILABLE';

export type ConversationHistoryRangeImportState = 'PENDING' | 'AWAITING_CONFIRMATION' | 'IMPORTED' | 'SKIPPED_UNAVAILABLE';

export type HistoryImportOperationState = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'REVOKED' | 'FAILED';

export interface ConversationHistoryStreamRecord {
  readonly historyStreamId: string;
  readonly userId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly surfaceId: string;
  readonly nativeSessionId: string;
  readonly readerId: string;
  readonly readerVersion: number;
  readonly cursorJson: string | null;
  readonly state: ConversationHistoryStreamState;
  readonly discoveryGeneration: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ConversationHistoryRangeRecord {
  readonly historyRangeId: string;
  readonly historyStreamId: string;
  readonly nativeRangeKey: string;
  readonly rangeSeq: number;
  readonly fidelity: ConversationHistoryRangeFidelity;
  readonly missingReason: string | null;
  readonly compressionSource: string | null;
  readonly estimatedLossNote: string | null;
  readonly plannedEventCount: number;
  /** SHA-256 over the reader's canonical native event identities and payloads. */
  readonly contentSha256: string | null;
  /** Total UTF-8 payload bytes covered by contentSha256. */
  readonly contentByteLength: number;
  readonly importedEventCount: number;
  readonly importState: ConversationHistoryRangeImportState;
  readonly importOperationId: string | null;
  readonly lastObservedGeneration: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface HistoryImportOperationRecord {
  readonly operationId: string;
  readonly historyStreamId: string;
  readonly state: HistoryImportOperationState;
  readonly claimToken: string | null;
  readonly leaseUntilMs: number | null;
  readonly attemptCount: number;
  readonly nextRetryAtMs: number | null;
  /** The exact Agent-scoped CONVERSATION_HISTORY_READ grant frozen by the operation. */
  readonly authorizationPermissionId: string;
  readonly authorizationGeneration: number;
  readonly rangeSetDigest: string;
  readonly readerId: string;
  readonly readerVersion: number;
  readonly deadlineAtMs: number;
  readonly plannedEventCount: number;
  readonly importedEventCount: number;
  readonly lastErrorCode: string | null;
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type HistoryImportPreviewStatus = 'ACTIVE' | 'CONFIRMED' | 'EXPIRED';

export interface HistoryImportPreviewRecord {
  readonly previewId: string;
  readonly requestId: string;
  readonly userId: string;
  readonly historyStreamId: string;
  readonly rangeSetDigest: string;
  readonly compressedRangeCount: number;
  readonly plannedEventCount: number;
  readonly displayJson: string;
  readonly status: HistoryImportPreviewStatus;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly confirmedAtMs: number | null;
  readonly importOperationId: string | null;
}

// Windows readers can include cold CLI startup and scheduler delay.
export const HISTORY_READER_CALL_TIMEOUT_MS = process.platform === 'win32' ? 15_000 : 5_000;
export const HISTORY_RANGE_PAGE_MAX_RANGES = 500;
export const HISTORY_RANGE_PAGE_MAX_BYTES = 1024 * 1024;
export const HISTORY_EVENT_PAGE_MAX_EVENTS = 100;
export const HISTORY_EVENT_PAGE_MAX_BYTES = 1024 * 1024;
export const HISTORY_IMPORT_MAX_PLANNED_EVENTS = 50_000;
export const HISTORY_IMPORT_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
export const HISTORY_CURSOR_MAX_BYTES = 4_096;

const utf8String = (minimum: number, maximum: number) =>
  z.string().refine((value) => {
    const bytes = Buffer.byteLength(value, 'utf8');
    return bytes >= minimum && bytes <= maximum;
  }, `must contain ${minimum}..${maximum} UTF-8 bytes`);
const nullableDetail = utf8String(1, 1_024).nullable();

/** The reader's honest per-range report; fidelity is never laundered by the owner. */
export const ConversationHistoryRangeReportSchema = z
  .object({
    nativeRangeKey: utf8String(1, 512),
    fidelity: z.enum(['ORIGINAL_COMPLETE', 'ORIGINAL_PARTIAL', 'COMPRESSED', 'UNAVAILABLE']),
    missingReason: nullableDetail,
    compressionSource: nullableDetail,
    estimatedLossNote: nullableDetail,
    plannedEventCount: z.number().int().min(0).max(HISTORY_IMPORT_MAX_PLANNED_EVENTS),
    contentSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .nullable(),
    contentByteLength: z.number().int().min(0).max(HISTORY_IMPORT_MAX_BUFFERED_BYTES),
  })
  .strict()
  .superRefine((range, context) => {
    const metadata = [range.missingReason, range.compressionSource, range.estimatedLossNote];
    const valid =
      (range.fidelity === 'ORIGINAL_COMPLETE' && metadata.every((value) => value === null)) ||
      (range.fidelity === 'ORIGINAL_PARTIAL' && range.missingReason !== null && range.compressionSource === null) ||
      (range.fidelity === 'COMPRESSED' && range.missingReason === null && range.compressionSource !== null && range.estimatedLossNote !== null) ||
      (range.fidelity === 'UNAVAILABLE' &&
        range.missingReason !== null &&
        range.compressionSource === null &&
        range.estimatedLossNote === null &&
        range.plannedEventCount === 0);
    if (!valid) context.addIssue({ code: 'custom', message: 'fidelity metadata is inconsistent' });
    if ((range.fidelity === 'UNAVAILABLE') !== (range.contentSha256 === null)) {
      context.addIssue({ code: 'custom', message: 'content cut does not match fidelity' });
    }
    if (range.fidelity === 'UNAVAILABLE' && range.contentByteLength !== 0) {
      context.addIssue({ code: 'custom', message: 'unavailable range cannot report content bytes' });
    }
  });
export type ConversationHistoryRangeReport = z.infer<typeof ConversationHistoryRangeReportSchema>;

/** One native history event mapped onto the ConnectorEvent identity axes. */
export const ConversationHistoryEventSchema = z
  .object({
    nativeTurnId: utf8String(1, 1_024),
    nativeEvent: AgentConnectorNativeEventSchema.nullable().optional(),
    eventKind: z.enum(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']),
    payload: z.string().refine((value) => Buffer.byteLength(value, 'utf8') > 0, 'payload is empty'),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    stopCycle: z.number().int().min(1).nullable(),
  })
  .strict()
  .superRefine((event, context) => {
    if ((event.eventKind === 'ASSISTANT_STOP_OBSERVED') !== (event.stopCycle !== null)) {
      context.addIssue({ code: 'custom', message: 'stopCycle does not match eventKind' });
    }
  });
export type ConversationHistoryEvent = z.infer<typeof ConversationHistoryEventSchema>;

/** Canonical content cut shared by every history reader and the Source owner. */
export function historyEventContentCut(events: readonly ConversationHistoryEvent[]): {
  readonly contentSha256: string;
  readonly contentByteLength: number;
} {
  const hash = createHash('sha256');
  let contentByteLength = 0;
  for (const event of events) {
    lengthPrefixUpdate(hash, event.nativeTurnId);
    if (event.nativeEvent != null) lengthPrefixUpdate(hash, JSON.stringify(event.nativeEvent));
    lengthPrefixUpdate(hash, event.eventKind);
    lengthPrefixUpdate(hash, event.payload);
    lengthPrefixUpdate(hash, event.occurredAtMs === null ? '' : String(event.occurredAtMs));
    lengthPrefixUpdate(hash, event.stopCycle === null ? '' : String(event.stopCycle));
    contentByteLength += Buffer.byteLength(event.payload, 'utf8');
  }
  return { contentSha256: hash.digest('hex'), contentByteLength };
}

const readerCursor = utf8String(1, HISTORY_CURSOR_MAX_BYTES).nullable();
export const ConversationHistoryRangePageSchema = z
  .object({
    ranges: z.array(ConversationHistoryRangeReportSchema).max(HISTORY_RANGE_PAGE_MAX_RANGES),
    nextCursor: readerCursor,
    complete: z.boolean(),
  })
  .strict();
export interface ConversationHistoryRangePage {
  readonly ranges: readonly ConversationHistoryRangeReport[];
  readonly nextCursor: string | null;
  readonly complete: boolean;
}

export const ConversationHistoryEventPageSchema = z
  .object({
    events: z.array(ConversationHistoryEventSchema).max(HISTORY_EVENT_PAGE_MAX_EVENTS),
    nextCursor: readerCursor,
    complete: z.boolean(),
  })
  .strict();
export interface ConversationHistoryEventPage {
  readonly events: readonly ConversationHistoryEvent[];
  readonly nextCursor: string | null;
  readonly complete: boolean;
}

/**
 * The reader port. Both calls are explicit bounded async pages with the same
 * cancellation/deadline identity the owner enforces. describeRanges pages one
 * native session's ranges behind an opaque cursor the owner persists verbatim;
 * readRangeEvents pages one range's events and is only ever called for ranges whose import is
 * authorized (never for UNAVAILABLE, never for COMPRESSED before a CONFIRMED
 * preview exists). A native compaction marker degrades exactly the ranges the
 * reader reports as COMPRESSED or UNAVAILABLE — never the whole session.
 */
export interface ConversationHistoryReader {
  readonly readerId: string;
  readonly readerVersion: number;
  describeRanges(input: {
    readonly nativeSessionId: string;
    readonly cursor: string | null;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
    readonly maxRanges: number;
    readonly maxBytes: number;
  }): Promise<ConversationHistoryRangePage>;
  readRangeEvents(input: {
    readonly nativeSessionId: string;
    readonly nativeRangeKey: string;
    readonly cursor: string | null;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
    readonly maxEvents: number;
    readonly maxBytes: number;
  }): Promise<ConversationHistoryEventPage>;
}

/** The durable question about one operation's own exact grant, by identity. */
export interface ConversationHistoryEligibilityPort {
  check(input: { userId: string; permissionId: string }): {
    /** True only while this exact grant row exists for the user and stays granted. */
    readonly granted: boolean;
    /** The exact grant generation frozen by discovery/import. */
    readonly generation: number | null;
  };
}

/** The ports the history owner needs from composition (attach-time wiring). */
export interface ConversationHistoryPorts {
  readonly readerCancellationSettlementMs?: number | undefined;
  readonly readerFor: (readerId: string, readerVersion: number) => ConversationHistoryReader | null;
  /** Resolves the single current exact Agent-scoped history-read grant. */
  readonly historyReadGrant: (input: { userId: string; agentRegistrationId: string }) => { readonly permissionId: string; readonly generation: number } | null;
  readonly eligibility: ConversationHistoryEligibilityPort;
  /** The same inbox drain the live CAPTURE lane uses. */
  readonly drain: (input: { inboxId: string; claimToken: string }) => 'committed' | 'discarded' | 'failed-corrupt';
  readonly retryPolicy: {
    readonly maxAttempts: number;
    delayMs(attempt: number, operationId: string): number;
  };
  readonly claimLeaseMs: number;
  readonly previewTtlMs: number;
  readonly importDeadlineMs: number;
  readonly inboxLimits: {
    readonly maxPendingEvents: number;
    readonly maxPendingPayloadBytes: number;
  };
  /** Content-free terminal failure callback for the Needs Attention projection. */
  readonly onTerminalFailure?: ((failure: { readonly operationId: string; readonly errorCode: string; readonly attempts: number }) => void) | undefined;
}

/** Content-free display facts of one previewed COMPRESSED range. */
export interface HistoryImportPreviewDisplayRange {
  readonly nativeRangeKey: string;
  readonly fidelity: ConversationHistoryRangeFidelity;
  readonly missingReason: string | null;
  readonly compressionSource: string | null;
  readonly estimatedLossNote: string | null;
  readonly plannedEventCount: number;
}

export interface HistoryRangeCutFacts extends HistoryImportPreviewDisplayRange {
  readonly contentSha256: string | null;
  readonly contentByteLength: number;
}

/** Everything the confirmation surface shows; never event content. */
export interface HistoryImportPreviewDisplay {
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly surfaceId: string;
  readonly nativeSessionId: string;
  readonly ranges: readonly HistoryImportPreviewDisplayRange[];
}

function lengthPrefixUpdate(hash: ReturnType<typeof createHash>, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  hash.update(`${bytes.byteLength}:`);
  hash.update(bytes);
}

/**
 * The range-set digest: sha256 over the length-prefix-encoded stream identity
 * and every covered range's identity and display facts, ranges sorted by
 * native_range_key. Any drift between preview and confirm changes it.
 */
export function historyRangeSetDigest(
  stream: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    surfaceId: string;
    nativeSessionId: string;
  },
  ranges: readonly HistoryRangeCutFacts[],
): string {
  const hash = createHash('sha256');
  lengthPrefixUpdate(hash, stream.agentRegistrationId);
  lengthPrefixUpdate(hash, stream.connectorInstallationId);
  lengthPrefixUpdate(hash, stream.surfaceId);
  lengthPrefixUpdate(hash, stream.nativeSessionId);
  const sorted = [...ranges].sort((left, right) => left.nativeRangeKey.localeCompare(right.nativeRangeKey));
  lengthPrefixUpdate(hash, String(sorted.length));
  for (const range of sorted) {
    lengthPrefixUpdate(hash, range.nativeRangeKey);
    lengthPrefixUpdate(hash, range.fidelity);
    lengthPrefixUpdate(hash, range.missingReason ?? '');
    lengthPrefixUpdate(hash, range.compressionSource ?? '');
    lengthPrefixUpdate(hash, range.estimatedLossNote ?? '');
    lengthPrefixUpdate(hash, String(range.plannedEventCount));
    lengthPrefixUpdate(hash, range.contentSha256 ?? '');
    lengthPrefixUpdate(hash, String(range.contentByteLength));
  }
  return hash.digest('hex');
}

/** The import_state a fresh or re-reported range takes from its fidelity. */
export function historyRangeImportStateFor(fidelity: ConversationHistoryRangeFidelity): ConversationHistoryRangeImportState {
  if (fidelity === 'UNAVAILABLE') return 'SKIPPED_UNAVAILABLE';
  if (fidelity === 'COMPRESSED') return 'AWAITING_CONFIRMATION';
  return 'PENDING';
}

export class ConversationHistoryStreamUnknown extends Error {
  readonly code = 'CONVERSATION_HISTORY_STREAM_UNKNOWN';
  constructor(readonly historyStreamId: string) {
    super(`No conversation history stream with id ${historyStreamId}`);
    this.name = 'ConversationHistoryStreamUnknown';
  }
}

/** The reader's page report is structurally unacceptable (never a SQLite CHECK surprise). */
export class ConversationHistoryReaderReportInvalid extends Error {
  readonly code = 'CONVERSATION_HISTORY_READER_REPORT_INVALID';
  constructor(detail: string) {
    super(`The history reader report is invalid: ${detail}`);
    this.name = 'ConversationHistoryReaderReportInvalid';
  }
}

export class ConversationHistoryReaderCancelled extends Error {
  readonly code = 'CONVERSATION_HISTORY_READER_CANCELLED';
  constructor() {
    super('The history reader call was cancelled');
    this.name = 'ConversationHistoryReaderCancelled';
  }
}

export class ConversationHistoryReaderDeadline extends Error {
  readonly code = 'CONVERSATION_HISTORY_READER_DEADLINE_EXCEEDED';
  constructor() {
    super('The history reader call exceeded its wall-clock deadline');
    this.name = 'ConversationHistoryReaderDeadline';
  }
}

/** The reader identity a stream was registered with differs from the syncing reader. */
export class ConversationHistoryReaderDrift extends Error {
  readonly code = 'CONVERSATION_HISTORY_READER_DRIFT';
  constructor(readonly historyStreamId: string) {
    super(`Conversation history stream ${historyStreamId} is bound to a different reader`);
    this.name = 'ConversationHistoryReaderDrift';
  }
}

export class ConversationHistoryReadUnauthorized extends Error {
  readonly code = 'CONVERSATION_HISTORY_READ_UNAUTHORIZED';
  constructor() {
    super('Reading this Agent history requires an active exact history-read permission');
    this.name = 'ConversationHistoryReadUnauthorized';
  }
}

export class ConversationHistoryRegistrationInvalid extends Error {
  readonly code = 'CONVERSATION_HISTORY_REGISTRATION_INVALID';

  constructor() {
    super('The selected Agent registration has no native history integration');
    this.name = 'ConversationHistoryRegistrationInvalid';
  }
}

export class ConversationHistoryDiscoveryGap extends Error {
  readonly code = 'CONVERSATION_HISTORY_DISCOVERY_GAP';
  constructor(readonly missingRangeCount: number) {
    super(`The native history rescan omitted ${missingRangeCount} previously observed range(s)`);
    this.name = 'ConversationHistoryDiscoveryGap';
  }
}

export class ConversationHistoryRangeNotImportable extends Error {
  readonly code = 'CONVERSATION_HISTORY_RANGE_NOT_IMPORTABLE';
  constructor(detail: string) {
    super(`The history range cannot be imported this way: ${detail}`);
    this.name = 'ConversationHistoryRangeNotImportable';
  }
}

export type HistoryImportPreviewInvalidReason = 'NOT_FOUND' | 'CONSUMED' | 'EXPIRED' | 'DRIFTED' | 'REQUEST_CONFLICT' | 'NOTHING_TO_CONFIRM';

export class ConversationHistoryPreviewInvalid extends Error {
  readonly code = 'HISTORY_IMPORT_PREVIEW_INVALID';
  constructor(readonly reason: HistoryImportPreviewInvalidReason) {
    super(`The history import preview is not confirmable: ${reason}`);
    this.name = 'ConversationHistoryPreviewInvalid';
  }
}

/** Retryable execution signal: an earlier event of the same session is still pending. */
export class ConversationHistoryImportDeferred extends Error {
  readonly code = 'HISTORY_IMPORT_DEFERRED';
  constructor() {
    super('An earlier event of the same native session is still pending in the inbox');
    this.name = 'ConversationHistoryImportDeferred';
  }
}

/** Retryable execution signal: the frozen import deadline passed mid-operation. */
export class ConversationHistoryImportDeadline extends Error {
  readonly code = 'HISTORY_IMPORT_DEADLINE_EXCEEDED';
  constructor() {
    super('The history import operation exceeded its frozen deadline');
    this.name = 'ConversationHistoryImportDeadline';
  }
}
