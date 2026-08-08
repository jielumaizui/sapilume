import { z } from 'zod';

/** SourceEvidence domain records (internal; browser read models arrive later). */

export const SourceKindSchema = z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']);
export type SourceKind = z.infer<typeof SourceKindSchema>;

/**
 * The capture-time Project of a Source. LEGACY_PROJECT_UNRESOLVED rows keep
 * their evidence readable for user repair but can never enter Cognition or
 * Context; no default Project is ever guessed for them.
 */
export const SourceProjectStatusSchema = z.enum(['RESOLVED', 'LEGACY_PROJECT_UNRESOLVED']);
export type SourceProjectStatus = z.infer<typeof SourceProjectStatusSchema>;

const sourceProjectRefinement = (
  source: { projectStatus: SourceProjectStatus; projectId: string | null },
  context: z.RefinementCtx,
): void => {
  if ((source.projectStatus === 'RESOLVED') !== (source.projectId !== null)) {
    context.addIssue({
      code: 'custom',
      path: ['projectStatus'],
      message: 'project status and project id disagree',
    });
  }
};

/**
 * One Source lineage. Conversation facts live only on AGENT_CONVERSATION
 * sources; a MANUAL_FILE source never carries a turn or Agent identity.
 */
export const SourceRecordSchema = z.discriminatedUnion('sourceKind', [
  z
    .object({
      sourceId: z.string().min(1),
      sourceKind: z.literal('AGENT_CONVERSATION'),
      /** Stable, opaque lineage key (conversation identity tuple). */
      sourceKey: z.string().min(1),
      projectId: z.string().min(1).nullable(),
      projectStatus: SourceProjectStatusSchema,
      sourceGeneration: z.number().int().min(1),
      turnId: z.string().min(1).nullable(),
      agentRegistrationId: z.string().min(1),
      connectorInstallationId: z.string().min(1),
      nativeSessionId: z.string().min(1),
      nativeTurnId: z.string().min(1).nullable(),
    })
    .strict()
    .superRefine(sourceProjectRefinement),
  z
    .object({
      sourceId: z.string().min(1),
      sourceKind: z.literal('MANUAL_FILE'),
      /** Stable, opaque lineage key (the import operation identity). */
      sourceKey: z.string().min(1),
      projectId: z.string().min(1).nullable(),
      projectStatus: SourceProjectStatusSchema,
      sourceGeneration: z.number().int().min(1),
      turnId: z.null(),
      agentRegistrationId: z.null(),
      connectorInstallationId: z.null(),
      nativeSessionId: z.null(),
      nativeTurnId: z.null(),
    })
    .strict()
    .superRefine(sourceProjectRefinement),
]);
export type SourceRecord = z.infer<typeof SourceRecordSchema>;

export const RevisionKindSchema = z.enum([
  'USER_PROMPT_SUBMITTED',
  'ASSISTANT_STOP_OBSERVED',
  'MANUAL_FILE_IMPORTED',
]);
export type RevisionKind = z.infer<typeof RevisionKindSchema>;

export const CompletenessSchema = z.enum(['COMPLETE']);
export type Completeness = z.infer<typeof CompletenessSchema>;

export const SourceRevisionRecordSchema = z
  .object({
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    parentSourceRevisionId: z.string().min(1).nullable(),
    revisionSeq: z.number().int().min(1),
    projectId: z.string().min(1).nullable(),
    revisionKind: RevisionKindSchema,
    completeness: CompletenessSchema,
    turnId: z.string().min(1).nullable(),
    eventIdentityKey: z.string().min(1),
    acceptanceSeq: z.number().int().min(1),
    nativeTurnId: z.string().min(1).nullable(),
    stopCycle: z.number().int().min(1).nullable(),
    stopHookActive: z.boolean().nullable(),
    contentId: z.string().min(1),
    agentSessionGeneration: z.number().int().min(1).nullable(),
    permissionGeneration: z.number().int().min(1).nullable(),
    deletionGenerationObserved: z.number().int().nonnegative().nullable(),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative().nullable(),
    receivedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((revision, context) => {
    const validKindState =
      revision.revisionKind === 'USER_PROMPT_SUBMITTED'
        ? revision.stopCycle === null && revision.stopHookActive === null
        : revision.revisionKind === 'ASSISTANT_STOP_OBSERVED'
          ? revision.stopCycle !== null && revision.stopHookActive !== null
          : revision.turnId === null &&
            revision.nativeTurnId === null &&
            revision.stopCycle === null &&
            revision.stopHookActive === null &&
            revision.agentSessionGeneration === null;
    if (!validKindState) {
      context.addIssue({
        code: 'custom',
        path: ['revisionKind'],
        message: 'revision kind and its kind-specific fields disagree',
      });
    }
  });
export type SourceRevisionRecord = z.infer<typeof SourceRevisionRecordSchema>;

/** An assistant Stop is AGENT_GENERATED and never becomes a user statement. */
export const EvidenceRoleSchema = z.enum([
  'USER',
  'AGENT_GENERATED',
  'DOCUMENT',
  'VERIFIED_OBSERVATION',
]);
export type EvidenceRole = z.infer<typeof EvidenceRoleSchema>;

export const EvidenceRecordSchema = z
  .object({
    evidenceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    role: EvidenceRoleSchema,
    fragmentOrdinal: z.number().int().min(1),
    projectId: z.string().min(1).nullable(),
    agentRegistrationId: z.string().min(1).nullable(),
  })
  .strict();
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;

export const EvidenceSpanRecordSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    evidenceId: z.string().min(1),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().nonnegative(),
    quoteSha256: z.string().min(1),
    lineStart: z.number().int().min(1).nullable(),
    lineEnd: z.number().int().min(1).nullable(),
  })
  .strict()
  .superRefine((span, context) => {
    if (span.endUtf8Byte < span.startUtf8Byte) {
      context.addIssue({
        code: 'custom',
        path: ['endUtf8Byte'],
        message: 'span end precedes its start',
      });
    }
  });
export type EvidenceSpanRecord = z.infer<typeof EvidenceSpanRecordSchema>;

/** Joined read row: one span with its evidence, revision and lineage facts. */
export const EvidenceSpanJoinSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    evidenceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    revisionSeq: z.number().int().min(1),
    fragmentOrdinal: z.number().int().min(1),
    role: EvidenceRoleSchema,
    revisionProjectId: z.string().min(1).nullable(),
    contentId: z.string().min(1),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative().nullable(),
    receivedAtMs: z.number().int().nonnegative(),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().nonnegative(),
    quoteSha256: z.string().min(1),
    lineStart: z.number().int().min(1).nullable(),
    lineEnd: z.number().int().min(1).nullable(),
  })
  .strict();
export type EvidenceSpanJoin = z.infer<typeof EvidenceSpanJoinSchema>;

/**
 * Evidence-level join of one content-containing row (F1-05 exact-quote
 * prefilter): no span fields — byte verification and sub-span resolution
 * happen in the owner. Revision timestamps travel with the evidence so a
 * newly cut exact-quote span retains the same temporal facts as every other
 * SourceEvidence read path.
 */
export const EvidenceContentJoinSchema = z
  .object({
    evidenceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
    revisionSeq: z.number().int().min(1),
    fragmentOrdinal: z.number().int().min(1),
    role: EvidenceRoleSchema,
    revisionProjectId: z.string().min(1).nullable(),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative().nullable(),
    receivedAtMs: z.number().int().nonnegative(),
    contentId: z.string().min(1),
  })
  .strict();
export type EvidenceContentJoin = z.infer<typeof EvidenceContentJoinSchema>;

/**
 * The public capture command: one accepted connector event. Project is a
 * capture-time fact supplied by the ConnectorTurn, never inferred later.
 */
export const CaptureConversationCommandSchema = z
  .object({
    turnId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    projectId: z.string().min(1),
    eventIdentityKey: z.string().min(1),
    acceptanceSeq: z.number().int().min(1),
    agentSessionGeneration: z.number().int().min(1),
    eventKind: RevisionKindSchema,
    payload: z.string().min(1),
    payloadSha256: z.string().min(1),
    stopCycle: z.number().int().min(1).nullable(),
    stopHookActive: z.boolean().nullable(),
    permissionGeneration: z.number().int().min(1),
    deletionGenerationObserved: z.number().int().nonnegative(),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative(),
    receivedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((command, context) => {
    const validKindState =
      command.eventKind === 'USER_PROMPT_SUBMITTED'
        ? command.stopCycle === null && command.stopHookActive === null
        : command.stopCycle !== null && command.stopHookActive !== null;
    if (!validKindState) {
      context.addIssue({
        code: 'custom',
        path: ['eventKind'],
        message: 'event kind and Stop fields disagree',
      });
    }
  });
export type CaptureConversationCommand = z.infer<typeof CaptureConversationCommandSchema>;

export type SourceCommitResult =
  | {
      readonly outcome: 'COMMITTED';
      readonly sourceRevisionId: string;
      readonly evidenceId: string;
      readonly evidenceSpanId: string;
      readonly sourceGeneration: number;
    }
  | {
      readonly outcome: 'REPLAYED';
      readonly sourceRevisionId: string;
      readonly evidenceId: string;
      readonly evidenceSpanId: string;
      readonly sourceGeneration: number;
    };

/** Read-window bounds of the public read port (contract invariants, not tunables). */
export const EVIDENCE_READ_MAX_WINDOW = 5;
export const EVIDENCE_READ_MAX_SPANS = 100;

/**
 * The three real read modes. Every read carries its Project and purpose;
 * evidence from another Project is never returned, and unresolved legacy
 * evidence comes back flagged ineligible for Cognition/Context.
 */
export const EvidenceReadRequestSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('EXACT_SPANS'),
      projectId: z.string().min(1),
      purpose: z.enum(['EXPLICIT_COMMAND', 'USER_INSPECTION', 'AUTOMATIC_COVERAGE']),
      evidenceSpanIds: z.array(z.string().min(1)).min(1).max(EVIDENCE_READ_MAX_SPANS),
    })
    .strict(),
  z
    .object({
      mode: z.literal('AROUND_REVISION'),
      projectId: z.string().min(1),
      purpose: z.literal('LOCAL_CONTEXT'),
      sourceRevisionId: z.string().min(1),
      window: z.number().int().min(0).max(EVIDENCE_READ_MAX_WINDOW),
    })
    .strict(),
  z
    .object({
      mode: z.literal('AFTER_COVERAGE'),
      projectId: z.string().min(1),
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
  readonly projectId: string | null;
  /** Source revision timing facts; carried to Cognition without reinterpretation. */
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number | null;
  readonly receivedAtMs: number;
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
  readonly quoteSha256: string;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  /** The exact bytes the span addresses, re-verified against quoteSha256. */
  readonly quote: string;
  readonly eligibleForCognition: boolean;
  readonly eligibleForContext: boolean;
}

export interface EvidenceBundle {
  readonly spans: readonly EvidenceSpanView[];
}

/** Narrow read port: DataLifecycle's current deletion barrier for a target. */
export interface DeletionBarrier {
  readonly generation: number;
  readonly sourceGeneration: number;
}

export interface DeletionBarrierPort {
  deletionBarrierFor(targetType: 'source', targetKey: string): DeletionBarrier | null;
}

// ---------------------------------------------------------------------------
// F1-06: the read-only windows Cognition's automatic coverage consumes
// (implementation plan §11 F1-06: SourceEvidence provides the Project/session/
// sequence windows; it never learns what Cognition does with them).
// ---------------------------------------------------------------------------

/** One revision inside a stream window, with every byte-verified span. */
export interface StreamWindowRevision {
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly revisionKind: RevisionKind;
  readonly acceptanceSeq: number;
  readonly spans: readonly EvidenceSpanView[];
}

/**
 * One ConnectorTurn of a conversation stream (the primary coverage unit). A
 * turn is complete once any Stop revision exists for it; a turn cut off by
 * the read bound before its Stop is reported separately, never as an open
 * tail.
 */
export interface ConversationStreamWindowTurn {
  readonly sourceId: string;
  readonly complete: boolean;
  readonly firstAcceptanceSeq: number;
  readonly lastAcceptanceSeq: number;
  readonly revisions: readonly StreamWindowRevision[];
}

export interface ConversationStreamWindow {
  readonly turns: readonly ConversationStreamWindowTurn[];
  /** The stream's latest revision fact, regardless of the cursor (tail detection). */
  readonly latestRevision: {
    readonly sourceRevisionId: string;
    readonly acceptanceSeq: number;
    readonly kind: RevisionKind;
  } | null;
}

/** Every byte-verified span of one file revision, in canonical byte order. */
export interface FileDistillationWindow {
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly canonicalByteLength: number;
  readonly spans: readonly EvidenceSpanView[];
}

/**
 * The durable-subject facts of one revision (Cognition maps them onto its
 * tagged union; this module never names Cognition types). Null when the
 * revision is unknown or its Project is unresolved.
 */
export type SourceDistillationContext =
  | {
      readonly sourceKind: 'AGENT_CONVERSATION';
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
      readonly projectId: string;
      readonly acceptanceSeq: number;
    }
  | {
      readonly sourceKind: 'MANUAL_FILE';
      readonly projectId: string;
      readonly acceptanceSeq: number;
    };

/**
 * The one user-adjustable file bound SourceEvidence owns (F1-02
 * ConfigurationCatalog): the single-file import ceiling. The default, range
 * and hard boundary have exactly this one declaration site.
 */
export const FILE_MAX_SIZE_MIB_KEY = 'file.max_size_mib';
export const FILE_MAX_SIZE_MIB_DEFAULT = 10;
export const FILE_MAX_SIZE_MIB_MIN = 1;
export const FILE_MAX_SIZE_MIB_MAX = 10;

/** Raw bytes are never rewritten except stripping one leading UTF-8 BOM. */
export const FileImportTransformCodeSchema = z.enum(['IDENTITY', 'UTF8_BOM_STRIPPED']);
export type FileImportTransformCode = z.infer<typeof FileImportTransformCodeSchema>;

export const ImportFileModeSchema = z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']);
export type ImportFileMode = z.infer<typeof ImportFileModeSchema>;

/** File-specific facts of one MANUAL_FILE Source (se_file_sources). */
export const FileSourceRecordSchema = z
  .object({
    sourceId: z.string().min(1),
    importOperationId: z.string().min(1),
    originalSha256: z.string().min(1),
    originalByteLength: z.number().int().nonnegative(),
    canonicalSha256: z.string().min(1),
    canonicalByteLength: z.number().int().nonnegative(),
    transformCode: FileImportTransformCodeSchema,
  })
  .strict();
export type FileSourceRecord = z.infer<typeof FileSourceRecordSchema>;

/** One committed import action (se_import_operations); its id answers replay. */
export const ImportOperationRecordSchema = z
  .object({
    importOperationId: z.string().min(1),
    importRequestId: z.string().min(1),
    permissionId: z.string().min(1),
    mode: ImportFileModeSchema,
    projectId: z.string().min(1),
    userId: z.string().min(1),
    sourceId: z.string().min(1),
    originalSha256: z.string().min(1),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ImportOperationRecord = z.infer<typeof ImportOperationRecordSchema>;

/**
 * The file-import commit command: digests and byte lengths are supplied by
 * the application layer and re-verified against canonicalText by the owner.
 */
export const IngestManualFileCommandSchema = z
  .object({
    importOperationId: z.string().min(1),
    importRequestId: z.string().min(1),
    permissionId: z.string().min(1),
    permissionGeneration: z.number().int().min(1),
    mode: ImportFileModeSchema,
    projectId: z.string().min(1),
    userId: z.string().min(1),
    originalSha256: z.string().min(1),
    originalByteLength: z.number().int().nonnegative(),
    canonicalSha256: z.string().min(1),
    canonicalByteLength: z.number().int().nonnegative(),
    transformCode: FileImportTransformCodeSchema,
    canonicalText: z.string(),
    receivedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type IngestManualFileCommand = z.infer<typeof IngestManualFileCommandSchema>;

export type SourceFileImportCommit = {
  readonly outcome: 'COMMITTED' | 'REPLAYED';
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
};

/** Typed configuration storage seam (app_*); owners route through it. */
export interface StoredConfigurationValue {
  readonly valueJson: string;
  readonly revision: number;
  readonly updatedAtMs: number;
}

export interface ConfigurationRevisionRecord {
  readonly revisionId: string;
  readonly key: string;
  /** Null on reset and on rejected attempts (no content). */
  readonly valueJson: string | null;
  readonly previousValueJson: string | null;
  readonly expectedRevision: number;
  readonly appliedRevision: number;
  readonly applyMode: string;
  readonly result: 'applied' | 'rejected';
  readonly reasonCode:
    | 'APPLIED'
    | 'VALUE_INVALID'
    | 'REVISION_CONFLICT'
    | 'HISTORICAL_REJECTED_REASON_UNAVAILABLE';
  readonly createdAtMs: number;
}

export interface ConfigurationStore {
  transact<T>(operation: () => T): T;
  readValue(key: string): StoredConfigurationValue | null;
  saveValue(input: {
    key: string;
    valueJson: string;
    expectedRevision: number;
    applyMode: string;
  }): number;
  resetValue(input: { key: string; expectedRevision: number; applyMode: string }): number;
  recordRejectedRevision(input: {
    key: string;
    expectedRevision: number;
    applyMode: string;
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT';
  }): void;
  listRevisions(key: string): ConfigurationRevisionRecord[];
}

/** CAS failure on an owner typed configuration command. */
export class ConfigurationRevisionConflict extends Error {
  readonly code = 'CONFIGURATION_REVISION_CONFLICT';

  constructor(readonly key: string) {
    super(`Configuration key ${key} changed since the expected revision`);
    this.name = 'ConfigurationRevisionConflict';
  }
}
