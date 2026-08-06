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

export const SourceRecordSchema = z
  .object({
    sourceId: z.string().min(1),
    sourceKind: SourceKindSchema,
    /** Stable, opaque lineage key (conversation identity tuple for conversations). */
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
  .superRefine((source, context) => {
    if (
      (source.projectStatus === 'RESOLVED') !==
      (source.projectId !== null)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['projectStatus'],
        message: 'project status and project id disagree',
      });
    }
  });
export type SourceRecord = z.infer<typeof SourceRecordSchema>;

export const RevisionKindSchema = z.enum(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']);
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
    nativeTurnId: z.string().min(1),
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
        : revision.stopCycle !== null && revision.stopHookActive !== null;
    if (!validKindState) {
      context.addIssue({
        code: 'custom',
        path: ['revisionKind'],
        message: 'revision kind and Stop fields disagree',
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
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().nonnegative(),
    quoteSha256: z.string().min(1),
    lineStart: z.number().int().min(1).nullable(),
    lineEnd: z.number().int().min(1).nullable(),
  })
  .strict();
export type EvidenceSpanJoin = z.infer<typeof EvidenceSpanJoinSchema>;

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
      purpose: z.enum(['EXPLICIT_COMMAND', 'USER_INSPECTION']),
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
