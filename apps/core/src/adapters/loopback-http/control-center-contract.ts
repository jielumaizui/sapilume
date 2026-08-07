import { z } from 'zod';
import { AgentListEntrySchema } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import {
  DataUseKindSchema,
  ProcessingLocationSchema,
  DataUseRetentionPolicySchema,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  ProjectStateSchema,
  UserControlStateSchema,
} from '../../modules/user-control/user-control-contract.js';

/** Browser grant view: identical to the domain grant minus the single local user id. */
export const DataUseGrantViewSchema = z
  .object({
    permissionId: z.string().min(1),
    useKind: DataUseKindSchema,
    agentRegistrationId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    sourceId: z.string().min(1).nullable(),
    operationId: z.string().min(1).nullable(),
    processingLocation: ProcessingLocationSchema.nullable(),
    providerId: z.string().min(1).nullable(),
    profileGeneration: z.number().int().min(1).nullable(),
    state: z.enum(['active', 'revoked']),
    generation: z.number().int().min(1),
    retentionPolicy: DataUseRetentionPolicySchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DataUseGrantView = z.infer<typeof DataUseGrantViewSchema>;

export const DataUseOverviewSchema = z
  .object({
    useKind: DataUseKindSchema,
    generation: z.number().int().min(1),
    grants: z.array(DataUseGrantViewSchema),
  })
  .strict();
export type DataUseOverview = z.infer<typeof DataUseOverviewSchema>;

/**
 * Standing scoped grant command from the browser. F1-04 (S-4): a
 * model-processing grant must name its exact provider/location/profile
 * generation — a wildcard grant for COGNITION_MODEL_PROCESSING is rejected
 * at the boundary; the other use kinds never carry model scope dimensions.
 */
export const DataUseGrantCommandSchema = z
  .object({
    useKind: DataUseKindSchema,
    projectId: z.string().min(1).nullable().default(null),
    agentRegistrationId: z.string().min(1).nullable().default(null),
    processingLocation: ProcessingLocationSchema.nullable().default(null),
    providerId: z.string().min(1).nullable().default(null),
    profileGeneration: z.number().int().min(1).nullable().default(null),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.useKind === 'COGNITION_MODEL_PROCESSING') {
      if (
        command.processingLocation === null ||
        command.providerId === null ||
        command.profileGeneration === null
      ) {
        context.addIssue({
          code: 'custom',
          path: ['providerId'],
          message:
            'a model-processing grant must name the exact processing location, provider and profile generation',
        });
      }
      return;
    }
    if (
      command.processingLocation !== null ||
      command.providerId !== null ||
      command.profileGeneration !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['useKind'],
        message: 'only model-processing grants carry provider, location or profile generation',
      });
    }
  });
export type DataUseGrantCommand = z.infer<typeof DataUseGrantCommandSchema>;

export const DataUseRevokeCommandSchema = z
  .object({ permissionId: z.string().min(1) })
  .strict();
export type DataUseRevokeCommand = z.infer<typeof DataUseRevokeCommandSchema>;

export const DataUsesCommandResponseSchema = z
  .object({ dataUses: z.array(DataUseOverviewSchema) })
  .strict();
export type DataUsesCommandResponse = z.infer<typeof DataUsesCommandResponseSchema>;

/** Manual file import result: source facts only, never the path or content. */
export const SourceFileImportResponseSchema = z
  .object({
    outcome: z.enum(['COMMITTED', 'REPLAYED']),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    projectId: z.string().min(1),
    mode: z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']),
    /** IMPORT_AND_DISTILL: the enqueued MODEL operation; acceptance is async from it. */
    distillationOperationId: z.string().min(1).nullable(),
    originalSha256: z.string().min(1),
    originalByteLength: z.number().int().nonnegative(),
    canonicalSha256: z.string().min(1),
    canonicalByteLength: z.number().int().nonnegative(),
    transformCode: z.enum(['IDENTITY', 'UTF8_BOM_STRIPPED']),
    dataUses: z.array(DataUseOverviewSchema),
  })
  .strict();
export type SourceFileImportResponse = z.infer<typeof SourceFileImportResponseSchema>;

/** Typed ConfigurationCatalog entry as the Settings page renders it. */
export const ConfigurationEntryViewSchema = z
  .object({
    key: z.string().min(1),
    owner: z.string().min(1),
    valueType: z.literal('integer'),
    unit: z.string().min(1),
    scope: z.literal('USER_GLOBAL'),
    visibility: z.literal('STANDARD'),
    applyMode: z.enum(['HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED']),
    sensitivity: z.literal('PUBLIC_CONFIG'),
    /** AUTO keys resolve their effective number from the live formula. */
    defaultMode: z.enum(['FIXED', 'AUTO']),
    /** The fixed default or AUTO constant; null while AUTO is model-computed. */
    defaultValue: z.number().int().nullable(),
    hardMinimum: z.number().int(),
    hardMaximum: z.number().int(),
    savedValue: z.number().int().nullable(),
    /** Null only while an AUTO value needs a model that is not active yet. */
    effectiveValue: z.number().int().nullable(),
    revision: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type ConfigurationEntryView = z.infer<typeof ConfigurationEntryViewSchema>;

export const ConfigurationCatalogResponseSchema = z
  .object({ entries: z.array(ConfigurationEntryViewSchema) })
  .strict();
export type ConfigurationCatalogResponse = z.infer<typeof ConfigurationCatalogResponseSchema>;

export const ConfigurationChangesCommandSchema = z
  .object({
    changes: z
      .array(
        z
          .object({
            key: z.string().min(1),
            value: z.number().int(),
            expectedRevision: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();
export type ConfigurationChangesCommand = z.infer<typeof ConfigurationChangesCommandSchema>;

export const ConfigurationResetCommandSchema = z
  .object({ key: z.string().min(1), expectedRevision: z.number().int().nonnegative() })
  .strict();
export type ConfigurationResetCommand = z.infer<typeof ConfigurationResetCommandSchema>;

export const ConfigurationRevisionViewSchema = z
  .object({
    revisionId: z.string().min(1),
    key: z.string().min(1),
    value: z.number().int().nullable(),
    expectedRevision: z.number().int().nonnegative(),
    appliedRevision: z.number().int().nonnegative(),
    applyMode: z.enum(['HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED']),
    result: z.enum(['applied', 'rejected']),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const ConfigurationHistoryResponseSchema = z
  .object({ revisions: z.array(ConfigurationRevisionViewSchema) })
  .strict();
export type ConfigurationHistoryResponse = z.infer<typeof ConfigurationHistoryResponseSchema>;

/** LLM profile as the Settings model card renders it; the secret never appears. */
export const LlmModelProfileViewSchema = z
  .object({
    profileId: z.string().min(1),
    adapterKind: z.literal('OPENAI_COMPATIBLE'),
    endpointUrl: z.string().min(1),
    modelId: z.string().min(1),
    processingLocation: ProcessingLocationSchema,
    credentialSet: z.boolean(),
    credentialFingerprint: z.string().min(1).nullable(),
    inputBudgetTokens: z.number().int().min(1),
    outputBudgetTokens: z.number().int().min(1),
    timeoutMs: z.number().int().min(1000).max(120000),
    state: z.enum(['candidate', 'verified', 'active']),
    generation: z.number().int().min(1),
    verifiedAtMs: z.number().int().nonnegative().nullable(),
    /** REMOTE active only: whether an exact model-processing grant matches (null otherwise). */
    remoteProcessingGranted: z.boolean().nullable(),
    /** LOCAL active only: whether an exact model-processing grant matches (null otherwise). */
    localProcessingGranted: z.boolean().nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type LlmModelProfileView = z.infer<typeof LlmModelProfileViewSchema>;

export const LlmModelProfileResponseSchema = z
  .object({ profile: LlmModelProfileViewSchema.nullable() })
  .strict();
export type LlmModelProfileResponse = z.infer<typeof LlmModelProfileResponseSchema>;

export const LlmModelProfilePutCommandSchema = z
  .object({
    profileId: z.string().min(1).optional(),
    endpointUrl: z.string().min(1).max(2048),
    modelId: z.string().min(1).max(256),
    credential: z.discriminatedUnion('action', [
      z.object({ action: z.literal('keep') }).strict(),
      z.object({ action: z.literal('set'), secret: z.string().min(1).max(1024) }).strict(),
      z.object({ action: z.literal('clear') }).strict(),
    ]),
    inputBudgetTokens: z.number().int().min(1).max(1_000_000),
    outputBudgetTokens: z.number().int().min(1).max(1_000_000),
    timeoutMs: z.number().int().min(1000).max(120000),
  })
  .strict();
export type LlmModelProfilePutCommand = z.infer<typeof LlmModelProfilePutCommandSchema>;

/** Synthetic smoke: only built-in synthetic text ever leaves the process. */
export const LlmModelProfileSmokeCommandSchema = z
  .object({
    profileId: z.string().min(1),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();
export type LlmModelProfileSmokeCommand = z.infer<typeof LlmModelProfileSmokeCommandSchema>;

/** Activation CAS: checks generation, same-generation receipt and capability; never grants. */
export const LlmModelProfileActivateCommandSchema = z
  .object({
    profileId: z.string().min(1),
    expectedGeneration: z.number().int().min(1),
  })
  .strict();
export type LlmModelProfileActivateCommand = z.infer<typeof LlmModelProfileActivateCommandSchema>;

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

export const ControlCenterSessionSchema = z
  .object({
    sessionId: z.string().min(1),
    csrfToken: z.string().min(1),
    userControl: UserControlStateSchema,
    projects: z.array(ProjectStateSchema),
    dataUses: z.array(DataUseOverviewSchema),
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
    /** Null on archives written before F1-02 scoped grants existed. */
    dataUseGrants: z.number().int().nonnegative().nullable(),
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

/**
 * The browser explicit cognition command (F1-05): session + CSRF guarded,
 * project from the validated body. CORRECT/FORGET/CHANGE_SCOPE are
 * enumerated for wire stability but return OPERATION_NOT_AVAILABLE with zero
 * writes until F1-10; the Control Center does not advertise them.
 */
export const BrowserCognitionCommandRequestSchema = z
  .object({
    operation: z.enum(['REMEMBER', 'DISTILL', 'CORRECT', 'FORGET', 'CHANGE_SCOPE']),
    commandText: z.string().min(1).max(2000),
    projectId: z.string().min(1),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(16).nullable().default(null),
    exactQuote: z.string().min(1).max(2000).nullable().default(null),
    idempotencyKey: z.string().min(1).max(200),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.evidenceRefs !== null && command.exactQuote !== null) {
      context.addIssue({
        code: 'custom',
        path: ['exactQuote'],
        message: 'a command carries at most one target hint',
      });
    }
  });
export type BrowserCognitionCommandRequest = z.infer<typeof BrowserCognitionCommandRequestSchema>;

export const BrowserCognitionFinalResultSchema = z.enum([
  'SAVED',
  'SAVED_WITH_LIMITS',
  'NO_CHANGE',
  'NEEDS_TARGET',
  'NEEDS_SCOPE',
  'MODEL_SETUP_REQUIRED',
  'MODEL_PERMISSION_REQUIRED',
  'CONFLICT_RETRY_REQUIRED',
  'REFUSED',
  'FAILED',
]);
export type BrowserCognitionFinalResult = z.infer<typeof BrowserCognitionFinalResultSchema>;

/** The honest receipt: either the final result or PROCESSING (never "saved" early). */
export const BrowserCognitionCommandResponseSchema = z
  .object({
    outcome: z.enum(['FINAL', 'PROCESSING']),
    operationId: z.string().min(1),
    commandId: z.string().min(1),
    finalResult: BrowserCognitionFinalResultSchema.nullable(),
    cognitionId: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    userAction: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict().nullable(),
  })
  .strict();
export type BrowserCognitionCommandResponse = z.infer<typeof BrowserCognitionCommandResponseSchema>;
