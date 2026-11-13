import type { AgentConnectorNativeEvent } from '@sapilume/contracts/agent-connector-contract';
import { z } from 'zod';
import type { SourceParserId } from './source-import-formats.js';
import { SourceKindSchema } from './source-kind-contract.js';
import type { SourceParseWarning } from './source-parsers.js';
import type { SourceSpanNativeLocator } from './source-span-locators.js';

export type { SourceKind } from './source-kind-contract.js';
export { SourceKindSchema } from './source-kind-contract.js';

export const SourceLifecycleStateSchema = z.enum(['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED']);
export type SourceLifecycleState = z.infer<typeof SourceLifecycleStateSchema>;

export const SourceRecordSchema = z
  .object({
    sourceId: z.string().min(1),
    userId: z.string().min(1),
    sourceKind: SourceKindSchema,
    stableOriginKey: z.instanceof(Buffer),
    originAgentId: z.string().min(1).nullable(),
    connectorInstallationId: z.string().min(1).nullable(),
    nativeSessionId: z.string().min(1).nullable(),
    sourceGeneration: z.number().int().min(1),
    conversationCaptureGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    lifecycleState: SourceLifecycleStateSchema,
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type SourceRecord = z.infer<typeof SourceRecordSchema>;

export const SourceOrganizationRecordSchema = z
  .object({
    sourceId: z.string().min(1),
    displayName: z.string().min(1).max(512).nullable(),
    folderId: z.string().min(1).nullable(),
    observedPathHint: z.string().min(1).nullable(),
    organizationRevision: z.number().int().min(1),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type SourceOrganizationRecord = z.infer<typeof SourceOrganizationRecordSchema>;

export const SourceFolderRecordSchema = z
  .object({
    folderId: z.string().min(1),
    parentFolderId: z.string().min(1).nullable(),
    displayName: z.string().min(1).max(512),
    folderRevision: z.number().int().min(1),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type SourceFolderRecord = z.infer<typeof SourceFolderRecordSchema>;

export const RevisionKindSchema = z.enum([
  'USER_PROMPT_SUBMITTED',
  'ASSISTANT_STOP_OBSERVED',
  'FILE_IMPORTED',
  'VERIFIED_OBSERVATION_RECORDED',
  'USER_COMMAND_RECORDED',
  'WEB_FETCH_V1',
  'CAPABILITY_OUTPUT_V1',
]);
export type RevisionKind = z.infer<typeof RevisionKindSchema>;

export const CompletenessSchema = z.enum(['COMPLETE', 'PARTIAL']);
export type Completeness = z.infer<typeof CompletenessSchema>;

/** Native capture origins plus the explicit non-native portable restore branch. */
export const ConversationOriginSchema = z.enum(['LIVE', 'HISTORY_BACKFILL', 'PORTABLE_RESTORE']);
export type ConversationOrigin = z.infer<typeof ConversationOriginSchema>;

export const SourceRevisionRecordSchema = z
  .object({
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    parentSourceRevisionId: z.string().min(1).nullable(),
    revisionSeq: z.number().int().min(1),
    revisionKind: RevisionKindSchema,
    completeness: CompletenessSchema,
    origin: ConversationOriginSchema,
    contentId: z.string().min(1).nullable(),
    cwdHint: z.string().min(1).nullable(),
    nativeTurnId: z.string().min(1).nullable(),
    permissionGeneration: z.number().int().nonnegative(),
    deletionGenerationObserved: z.number().int().nonnegative(),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative().nullable(),
    committedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type SourceRevisionRecord = z.infer<typeof SourceRevisionRecordSchema>;

export const EvidenceRoleSchema = z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND']);
export type EvidenceRole = z.infer<typeof EvidenceRoleSchema>;

export const EvidenceRecordSchema = z
  .object({
    evidenceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    role: EvidenceRoleSchema,
    fragmentOrdinal: z.number().int().nonnegative(),
    agentRegistrationId: z.string().min(1).nullable(),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;

export const EvidenceSpanRecordSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    evidenceId: z.string().min(1),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().positive(),
    quoteSha256: z.string().regex(/^[a-f0-9]{64}$/),
    lineStart: z.number().int().min(1).nullable(),
    lineEnd: z.number().int().min(1).nullable(),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((span, context) => {
    if (span.endUtf8Byte <= span.startUtf8Byte) {
      context.addIssue({
        code: 'custom',
        path: ['endUtf8Byte'],
        message: 'span must contain at least one byte',
      });
    }
    if (span.lineStart !== null && span.lineEnd !== null && span.lineEnd < span.lineStart) {
      context.addIssue({
        code: 'custom',
        path: ['lineEnd'],
        message: 'line end precedes line start',
      });
    }
  });
export type EvidenceSpanRecord = z.infer<typeof EvidenceSpanRecordSchema>;

export const EvidenceSpanJoinSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    evidenceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    sourceKind: SourceKindSchema,
    revisionSeq: z.number().int().min(1),
    fragmentOrdinal: z.number().int().nonnegative(),
    role: EvidenceRoleSchema,
    contentId: z.string().min(1),
    lifecycleState: SourceLifecycleStateSchema,
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative().nullable(),
    committedAtMs: z.number().int().nonnegative(),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().positive(),
    quoteSha256: z.string().regex(/^[a-f0-9]{64}$/),
    lineStart: z.number().int().min(1).nullable(),
    lineEnd: z.number().int().min(1).nullable(),
  })
  .strict();
export type EvidenceSpanJoin = z.infer<typeof EvidenceSpanJoinSchema>;

export const CaptureConversationCommandSchema = z
  .object({
    connectorTurnId: z.string().min(1),
    userId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    eventKind: z.enum(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']),
    payload: z.string().min(1),
    payloadSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    cwdHint: z.string().min(1).nullable(),
    permissionGeneration: z.number().int().nonnegative(),
    deletionGenerationObserved: z.number().int().nonnegative(),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative(),
    receivedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type CaptureConversationCommand = z.infer<typeof CaptureConversationCommandSchema>;

export type SourceCommitResult = {
  readonly outcome: 'COMMITTED' | 'REPLAYED';
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
  readonly sourceGeneration: number;
};

export interface RunFeedbackSourceRecord {
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
  readonly textSha256: string;
  readonly lifecycleState: SourceLifecycleState;
}

export interface ConnectorEventIdentity {
  readonly nativeEvent?: AgentConnectorNativeEvent | null;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
}

export interface ConversationCaptureIdentity {
  readonly userId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
}

export interface ConversationCaptureScope {
  readonly sourceId: string | null;
  readonly conversationCaptureGeneration: number;
  readonly available: boolean;
}

export interface SourceConnectorAcceptanceInput extends ConnectorEventIdentity {
  readonly userId: string;
  readonly origin: ConversationOrigin;
  readonly historyRangeId?: string | null;
  readonly bridgeRequestId: string;
  readonly nativeCursor?: string | null;
  readonly continuityGap?: { readonly code: string; readonly afterCursor: string | null } | null;
  readonly agentSessionGeneration: number;
  readonly permissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly stopCycle: number | null;
  readonly stopHookActive: boolean | null;
  readonly payloadSha256: string;
  readonly payload: string;
  readonly cwdHint: string | null;
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number;
}

export interface SourceConnectorTurnRecord extends ConnectorEventIdentity {
  readonly captureSourceId: string;
  readonly connectorTurnId: string;
  readonly inboxId: string | null;
  readonly origin: ConversationOrigin;
  readonly historyRangeId: string | null;
  readonly historyRangeFidelity: 'ORIGINAL_COMPLETE' | 'ORIGINAL_PARTIAL' | 'COMPRESSED' | null;
  readonly liveObservedAtMs: number | null;
  readonly nativeCursor: string | null;
  readonly continuityGap: { readonly code: string; readonly afterCursor: string | null } | null;
  readonly agentSessionGeneration: number;
  readonly permissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly stopCycle: number | null;
  readonly stopHookActive: boolean | null;
  readonly payloadSha256: string;
  readonly cwdHint: string | null;
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number;
  readonly sourceRevisionId: string | null;
}

export interface SourceConnectorInboxRecord extends SourceConnectorTurnRecord {
  readonly acceptanceSeq: number;
  readonly inboxId: string;
  readonly bridgeRequestId: string;
  readonly receivedAtMs: number;
  readonly payload: string | null;
  readonly status: 'accepted' | 'running' | 'retry_wait' | 'committed' | 'discarded' | 'failed';
  readonly retryCount: number;
  readonly dueAtMs: number;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimedAtMs: number | null;
  readonly leaseUntilMs: number | null;
}

export interface SourceConnectorInboxClaim {
  readonly record: SourceConnectorInboxRecord;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
}

export interface SourceConnectorFailureSummary {
  readonly count: number;
  readonly latestInboxId: string;
  readonly latestEventKind: SourceConnectorInboxRecord['eventKind'];
  readonly latestErrorCode: string;
  readonly latestAttempts: number;
}

export type SourceConnectorAcceptance = {
  readonly outcome: 'ACCEPTED' | 'NO_CHANGE_IDEMPOTENT';
  readonly inboxId: string | null;
  readonly connectorTurnId: string;
  readonly stopCycle: number | null;
};

export const EVIDENCE_READ_MAX_WINDOW = 5;
export const EVIDENCE_READ_MAX_SPANS = 100;

export const EvidenceReadRequestSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('EXACT_SPANS'),
      purpose: z.enum(['EXPLICIT_COMMAND', 'USER_INSPECTION', 'AUTOMATIC_COVERAGE', 'COGNITION_CONSOLIDATION', 'CONTEXT_ELIGIBILITY', 'CONTEXT_PACKAGING']),
      evidenceSpanIds: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal('AROUND_REVISION'),
      purpose: z.literal('LOCAL_CONTEXT'),
      sourceRevisionId: z.string().min(1),
      window: z.number().int().min(0).max(EVIDENCE_READ_MAX_WINDOW),
    })
    .strict(),
  z
    .object({
      mode: z.literal('AFTER_COVERAGE'),
      purpose: z.literal('AUTOMATIC_COVERAGE'),
      sourceId: z.string().min(1),
      afterRevisionSeq: z.number().int().min(0),
      limit: z.number().int().min(1).max(EVIDENCE_READ_MAX_SPANS),
    })
    .strict(),
]);
export type EvidenceReadRequest = z.infer<typeof EvidenceReadRequestSchema>;

export interface EvidenceSpanView {
  readonly evidenceSpanId: string;
  readonly evidenceId: string;
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly revisionSeq: number;
  readonly fragmentOrdinal: number;
  readonly role: EvidenceRole;
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number | null;
  readonly receivedAtMs: number;
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
  readonly quoteSha256: string;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly quote: string;
  readonly eligibleForCognition: boolean;
  readonly eligibleForContext: boolean;
}

export interface EvidenceBundle {
  readonly spans: readonly EvidenceSpanView[];
}

export interface EvidenceProvenanceItem {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly sourceKind: import('./source-kind-contract.js').SourceKind;
  readonly sourceGeneration: number;
  readonly decisionEpisodeKey: string;
  /** Null means the local lineage cannot establish an independent origin. */
  readonly provenanceGroupKey: string | null;
}

export interface EvidenceProvenanceProjection {
  readonly items: readonly EvidenceProvenanceItem[];
  readonly sourceCutDigest: string;
  readonly groupProjectionGeneration: number;
}

/** One resolved evidence span for the human-readable export (P2-01E). */
export interface ExportEvidenceSpan {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly revisionSeq: number;
  readonly role: EvidenceRole;
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
  readonly quoteSha256: string;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly quote: string;
  readonly nativeLocator: SourceSpanNativeLocator | null;
}

export interface ExportEvidenceSpanPage {
  readonly spans: readonly ExportEvidenceSpan[];
  /** Refs dropped because their Source is unreadable or behind a deletion barrier. */
  readonly omittedCount: number;
}

/** The export span read is an exact-refs batch, never an unbounded scan. */
export const EXPORT_SPAN_READ_MAX_REFS = 200;

export interface DeletionBarrier {
  readonly generation: number;
  readonly sourceGeneration: number;
}

export interface DeletionBarrierPort {
  deletionBarrierFor(targetType: 'source', targetKey: string): DeletionBarrier | null;
}

export interface StreamWindowRevision {
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly revisionKind: RevisionKind;
  readonly acceptanceSeq: number;
  readonly spans: readonly EvidenceSpanView[];
}

export interface ConversationStreamWindowTurn {
  readonly sourceId: string;
  readonly complete: boolean;
  readonly integrity: 'COMPLETE' | 'OPEN_TAIL' | 'INVALID_ORDER';
  readonly firstAcceptanceSeq: number;
  readonly lastAcceptanceSeq: number;
  readonly revisions: readonly StreamWindowRevision[];
}

export interface ConversationStreamWindow {
  readonly orderGap: { readonly code: 'ACCEPTANCE_ORDER_UNKNOWN'; readonly sourceRevisionId: string; readonly sourceId: string } | null;
  readonly turns: readonly ConversationStreamWindowTurn[];
  readonly pageComplete: boolean;
  readonly latestRevision: {
    readonly sourceRevisionId: string;
    readonly acceptanceSeq: number;
    readonly kind: RevisionKind;
  } | null;
}

export interface FileDistillationWindow {
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly canonicalByteLength: number;
  readonly spans: readonly EvidenceSpanView[];
}

export type SourceDistillationContext =
  | {
      readonly sourceKind: 'AGENT_CONVERSATION';
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
      readonly acceptanceSeq: number;
    }
  | {
      readonly sourceKind: 'FILE';
      readonly acceptanceSeq: number;
    };

export const FILE_MAX_SIZE_MIB_KEY = 'file.max_size_mib';
export const FILE_MAX_SIZE_MIB_DEFAULT = 10;
export const FILE_MAX_SIZE_MIB_MIN = 1;
export const FILE_MAX_SIZE_MIB_MAX = 64;

export const FileImportTransformCodeSchema = z.enum(['IDENTITY', 'UTF8_BOM_STRIPPED', 'PARSED']);
export type FileImportTransformCode = z.infer<typeof FileImportTransformCodeSchema>;

export const ImportFileModeSchema = z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']);
export type ImportFileMode = z.infer<typeof ImportFileModeSchema>;

export const FileImportReceiptSchema = z
  .object({
    importRequestId: z.string().min(1),
    userId: z.string().min(1),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    expectedSourceRevisionId: z.string().min(1).nullable(),
    evidenceId: z.string().min(1),
    primaryEvidenceSpanId: z.string().min(1),
    fileOriginId: z.string().min(1),
    mode: ImportFileModeSchema,
    originalSha256: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable(),
    canonicalSha256: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable(),
    distillationOperationId: z.string().min(1).nullable(),
    terminalResult: z.string().min(1).nullable(),
    createdAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative().nullable(),
    sourceDeletedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type FileImportReceipt = z.infer<typeof FileImportReceiptSchema>;

export const IngestFileCommandSchema = z
  .object({
    importRequestId: z.string().min(1),
    fileOriginId: z.string().min(1).nullable(),
    userId: z.string().min(1),
    mode: ImportFileModeSchema,
    displayName: z.string().min(1).max(512),
    permissionGeneration: z.number().int().nonnegative(),
    fileName: z.string().min(1).max(512),
    declaredMimeType: z.string().min(1).max(200),
    originalBytes: z.instanceof(Buffer),
    target: z
      .object({
        sourceId: z.string().min(1),
        expectedSourceRevisionId: z.string().min(1),
      })
      .strict()
      .nullable(),
    receivedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.target === null && command.fileOriginId === null) {
      context.addIssue({
        code: 'custom',
        path: ['fileOriginId'],
        message: 'new FILE Source requires an opaque file origin',
      });
    }
  });
export type IngestFileCommand = z.infer<typeof IngestFileCommandSchema>;

export interface PreparedFileIngestion {
  readonly command: Omit<IngestFileCommand, 'originalBytes'> & {
    readonly canonicalBytes: Buffer;
  };
  readonly parserId: SourceParserId;
  readonly parserVersion: number;
  readonly originalSha256: string;
  readonly originalByteLength: number;
  readonly canonicalSha256: string;
  readonly warnings: readonly SourceParseWarning[];
  readonly spans: readonly {
    readonly startUtf8Byte: number;
    readonly endUtf8Byte: number;
    readonly quoteSha256: string;
    readonly lineStart: number;
    readonly lineEnd: number;
  }[];
  /**
   * One format-native locator per span, index-aligned; null for the
   * in-process text/markdown parsers, which have no native coordinates.
   */
  readonly nativeLocators: readonly SourceSpanNativeLocator[] | null;
}

export type SourceFileImportCommit = {
  readonly outcome: 'COMMITTED' | 'REPLAYED';
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
  readonly distillationOperationId: string | null;
};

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
