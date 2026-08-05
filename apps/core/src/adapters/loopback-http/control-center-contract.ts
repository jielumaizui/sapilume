import { z } from 'zod';
import { AgentListEntrySchema } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import { DataUsePermissionViewSchema } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  ProjectStateSchema,
  UserControlStateSchema,
} from '../../modules/user-control/user-control-contract.js';

export const NeedsAttentionIssueSchema = z
  .object({
    issueId: z.string().min(1),
    code: z.string().min(1),
    objectKey: z.string().min(1),
    detail: z.string(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type NeedsAttentionIssue = z.infer<typeof NeedsAttentionIssueSchema>;

export const DiagnosticsSummarySchema = z
  .object({
    coreVersion: z.string().min(1),
    pendingJobs: z.number().int().nonnegative(),
    failedJobs: z.number().int().nonnegative(),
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

export const ControlCenterSessionSchema = z
  .object({
    sessionId: z.string().min(1),
    csrfToken: z.string().min(1),
    userControl: UserControlStateSchema,
    projects: z.array(ProjectStateSchema),
    dataUses: z.array(DataUsePermissionViewSchema),
    agents: z.array(AgentListEntrySchema),
    needsAttention: z.array(NeedsAttentionIssueSchema),
    diagnostics: DiagnosticsSummarySchema,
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
    needsAttention: z.array(NeedsAttentionIssueSchema),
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
    projects: z.number().int().nonnegative(),
    sources: z.number().int().nonnegative(),
    sourceRevisions: z.number().int().nonnegative(),
    pendingInboxEvents: z.number().int().nonnegative(),
    deletionTombstones: z.number().int().nonnegative(),
  })
  .strict();

export const BackupPreviewSchema = z
  .object({
    createdAtMs: z.number().int().positive(),
    maxMigrationVersion: z.number().int().nonnegative(),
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

export const BackupRestoreCommandSchema = z
  .object({
    path: z.string().min(1),
    confirmReintroduceOldData: z.boolean().optional(),
  })
  .strict();
export type BackupRestoreCommand = z.infer<typeof BackupRestoreCommandSchema>;

export const BackupRestoreResponseSchema = z
  .object({
    restored: z.literal(true),
    backup: BackupPreviewSchema,
    /**
     * Short-lived, same-Web-session proof that Core completed the restore.
     * The browser keeps it only across the mandatory reload and must ask Core
     * to consume it before rendering a success state.
     */
    receipt: z.string().min(32),
  })
  .strict();
export type BackupRestoreResponse = z.infer<typeof BackupRestoreResponseSchema>;

export const BackupRestoreReceiptCommandSchema = z
  .object({ receipt: z.string().min(32) })
  .strict();
export type BackupRestoreReceiptCommand = z.infer<typeof BackupRestoreReceiptCommandSchema>;

export const BackupRestoreReceiptResponseSchema = z
  .object({ verified: z.boolean() })
  .strict();
export type BackupRestoreReceiptResponse = z.infer<typeof BackupRestoreReceiptResponseSchema>;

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
