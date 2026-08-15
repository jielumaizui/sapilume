import { z } from 'zod';
import { AgentListEntrySchema } from '../../../gateway/local-agent-gateway/agent-connection-contract.js';
import { UserControlStateSchema } from '../../../modules/user-control/user-control-contract.js';
import { DataUseOverviewSchema } from './data-lifecycle.js';
import { ReadModelMetaSchema } from './read-model.js';
import {
  COGNITION_QUALITY_FINDING_KINDS,
  COGNITION_QUALITY_OBJECT_KINDS,
} from '../../../modules/cognition/cognition-quality-contract.js';

const CognitionQualityIssueTargetSchema = z.object({
  kind: z.literal('COGNITION_QUALITY_FINDING'),
  findingVersion: z.number().int().min(1),
  findingKind: z.enum(COGNITION_QUALITY_FINDING_KINDS),
  objectKind: z.enum(COGNITION_QUALITY_OBJECT_KINDS),
  objectId: z.string().min(1),
  cognitionIds: z.array(z.string().min(1)).max(8),
}).strict();

export const NeedsAttentionIssueSchema = z
  .object({
    issueId: z.string().min(1),
    code: z.string().min(1),
    objectKey: z.string().min(1),
    detail: z.string(),
    target: CognitionQualityIssueTargetSchema.optional(),
    activeFromMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type NeedsAttentionIssue = z.infer<typeof NeedsAttentionIssueSchema>;

export const NeedsAttentionPageSchema = z
  .object({
    issues: z.array(NeedsAttentionIssueSchema).max(50),
    totalCount: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).max(4_096).nullable(),
  })
  .strict();
export type NeedsAttentionPage = z.infer<typeof NeedsAttentionPageSchema>;

export const DiagnosticsSummarySchema = z
  .object({
    coreVersion: z.string().min(1),
    pendingJobs: z.number().int().nonnegative(),
    failedJobs: z.number().int().nonnegative(),
    /** F1-06 cognition/coverage facts; plain counts here, internals in technical. */
    cognition: z
      .object({
        pendingOperations: z.number().int().nonnegative(),
        processingOperations: z.number().int().nonnegative(),
        failedOperations: z.number().int().nonnegative(),
        openTails: z.number().int().nonnegative(),
        conflictOperations: z.number().int().nonnegative(),
        technical: z
          .object({
            processorVersion: z.string().min(1),
            coveredSegments: z.number().int().nonnegative(),
            holeSegments: z.number().int().nonnegative(),
            lexicalPendingReceipts: z.number().int().nonnegative(),
            lexicalFailedReceipts: z.number().int().nonnegative(),
            lexicalWatermarkSeq: z.number().int().nonnegative(),
            semanticRelations: z.number().int().nonnegative(),
          })
          .strict(),
      })
      .strict(),
    recentActivity: z.array(
      z
        .object({
          entryId: z.string().min(1),
          kind: z.string().min(1),
          summary: z.string(),
          createdAtMs: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
export type DiagnosticsSummary = z.infer<typeof DiagnosticsSummarySchema>;

export const DiagnosticsRecheckResponseSchema = z.object({
  checkedAtMs: z.number().int().nonnegative(),
  database: z.object({ quickCheck: z.literal('OK'), foreignKeyViolations: z.literal(0) }).strict(),
  diagnostics: DiagnosticsSummarySchema,
}).strict();
export type DiagnosticsRecheckResponse = z.infer<typeof DiagnosticsRecheckResponseSchema>;

/** F1-09's page-scoped Diagnostics response; bootstrap stays a tiny summary. */
// Do not use `.extend()` here: this repository's Zod build shares the shape
// object for an extension, which would accidentally enlarge session bootstrap.
export const F1DiagnosticsResponseSchema = z.object({
  ...DiagnosticsSummarySchema.shape,
  readModels: z
    .object({
      sources: ReadModelMetaSchema,
      workshop: ReadModelMetaSchema,
      hive: ReadModelMetaSchema,
      garden: ReadModelMetaSchema,
    })
    .strict(),
}).strict();
export type F1DiagnosticsResponse = z.infer<typeof F1DiagnosticsResponseSchema>;

export const ReadModelDescriptorsSchema = z.object({
  sources: ReadModelMetaSchema,
  workshop: ReadModelMetaSchema,
  hive: ReadModelMetaSchema,
  garden: ReadModelMetaSchema,
}).strict();

export const ControlCenterSessionSchema = z
  .object({
    sessionId: z.string().min(1),
    csrfToken: z.string().min(1),
    installationId: z.string().min(1),
    userControl: UserControlStateSchema,
    dataUses: z.array(DataUseOverviewSchema),
    agents: z.array(AgentListEntrySchema),
    needsAttention: NeedsAttentionPageSchema,
    diagnostics: DiagnosticsSummarySchema,
    readModels: ReadModelDescriptorsSchema,
    controlCenterAddress: z.url(),
  })
  .strict();
export type ControlCenterSession = z.infer<typeof ControlCenterSessionSchema>;

/** Explicit bearer header: unlike a Cookie, the browser never sends it to a
 * different port automatically. The SPA keeps the value in origin-scoped
 * localStorage, whose origin includes the port and is shared by bookmark-opened
 * tabs. */
export const WEB_SESSION_HEADER = 'x-sapilume-web-session';

export const ControlCenterSessionBootstrapSchema = ControlCenterSessionSchema.extend({
  sessionToken: z.string().min(32),
}).strict();
export type ControlCenterSessionBootstrap = z.infer<
  typeof ControlCenterSessionBootstrapSchema
>;

export const AgentsCommandResponseSchema = z
  .object({
    agents: z.array(AgentListEntrySchema),
    needsAttention: NeedsAttentionPageSchema,
    diagnostics: DiagnosticsSummarySchema,
  })
  .strict();
export type AgentsCommandResponse = z.infer<typeof AgentsCommandResponseSchema>;

export const ControlCenterOpenTicketResponseSchema = z
  .object({ openUrl: z.url() })
  .strict();
export type ControlCenterOpenTicketResponse = z.infer<
  typeof ControlCenterOpenTicketResponseSchema
>;

/** Browser-facing backup/restore commands and previews (F0-10). */
export const BackupInventoryPreviewSchema = z
  .object({
    sources: z.number().int().nonnegative(),
    sourceRevisions: z.number().int().nonnegative(),
    cognitions: z.number().int().nonnegative(),
    pendingOwnerWork: z.number().int().nonnegative(),
    deletionTombstones: z.number().int().nonnegative(),
    dataUseGrants: z.number().int().nonnegative(),
  })
  .strict();

export const BackupPreviewSchema = z
  .object({
    createdAtMs: z.number().int().positive(),
    schemaFamily: z.literal('sapilume-global-v1'),
    schemaVersion: z.number().int().positive(),
    installationId: z.string().min(1),
    inventory: BackupInventoryPreviewSchema,
  })
  .strict();
export type BackupPreview = z.infer<typeof BackupPreviewSchema>;

export const BackupCreateCommandSchema = z
  .object({ destinationPath: z.string().min(1).optional() })
  .strict();
export type BackupCreateCommand = z.infer<typeof BackupCreateCommandSchema>;

export const BackupCreateResponseSchema = z
  .object({
    path: z.string().min(1),
    createdAtMs: z.number().int().positive(),
    sizeBytes: z.number().int().nonnegative(),
    supportWarning: z.literal('ACTIVITY_LOG_WRITE_FAILED').nullable(),
  })
  .strict();
export type BackupCreateResponse = z.infer<typeof BackupCreateResponseSchema>;

export const BackupOperationProgressSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('IDLE') }).strict(),
  z.object({
    state: z.literal('RUNNING'),
    operation: z.enum(['CREATE', 'RESTORE']),
    phase: z.enum(['PREFLIGHT', 'SNAPSHOT', 'ENCRYPT', 'DECRYPT', 'VALIDATE', 'PUBLISH']),
    processedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive().nullable(),
    startedAtMs: z.number().int().positive(),
    updatedAtMs: z.number().int().positive(),
  }).strict(),
]);
export type BackupOperationProgress = z.infer<typeof BackupOperationProgressSchema>;

export const BackupRestoreCommandSchema = z
  .object({ path: z.string().min(1) })
  .strict();
export type BackupRestoreCommand = z.infer<typeof BackupRestoreCommandSchema>;

export const BackupRestoreResponseSchema = z
  .object({
    restored: z.literal(true),
    backup: BackupPreviewSchema,
    session: ControlCenterSessionBootstrapSchema,
  })
  .strict();
export type BackupRestoreResponse = z.infer<typeof BackupRestoreResponseSchema>;

/** Error envelope produced by the loopback API's sendError helper. */
export const ControlCenterErrorSchema = z
  .object({
    error: z
      .object({
        code: z.string().min(1),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();
