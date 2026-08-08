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
import { EffectiveCognitionScopeSchema } from '../../modules/cognition/cognition-scope-contract.js';
export {
  F1_CONFIGURATION_KEYS,
  type F1ConfigurationKey,
} from '../../application/configuration-keys.js';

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

/** Content-free open run projection; it does not expose turn text or Context. */
export const AgentRunViewSchema = z
  .object({
    runId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    state: z.literal('OPEN'),
    runStopResult: z.literal('UNSUPPORTED_BY_CONNECTOR').nullable(),
  })
  .strict();
export type AgentRunView = z.infer<typeof AgentRunViewSchema>;

export const AgentRunsResponseSchema = z
  .object({ projectId: z.string().min(1), runs: z.array(AgentRunViewSchema).max(100) })
  .strict();
export type AgentRunsResponse = z.infer<typeof AgentRunsResponseSchema>;

export const AgentRunStopCommandSchema = z
  .object({ projectId: z.string().min(1) })
  .strict();
export type AgentRunStopCommand = z.infer<typeof AgentRunStopCommandSchema>;

export const AgentRunStopResponseSchema = z
  .object({
    runId: z.string().min(1),
    outcome: z.literal('UNSUPPORTED_BY_CONNECTOR'),
    detail: z.string().min(1),
  })
  .strict();
export type AgentRunStopResponse = z.infer<typeof AgentRunStopResponseSchema>;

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

const ReadModelMetaSchema = z
  .object({
    schemaVersion: z.literal(2),
    watermark: z.number().int().nonnegative(),
    pendingReceipts: z.number().int().nonnegative(),
    failedReceipts: z.number().int().nonnegative(),
  })
  .strict();

/** Server-owned eligibility stamp for an otherwise disposable browser cache. */
export const DisplayCacheVersionResponseSchema = z
  .object({
    projectId: z.string().min(1),
    permissionGeneration: z.number().int().min(1),
    deletionGeneration: z.number().int().min(1),
  })
  .strict();
export type DisplayCacheVersionResponse = z.infer<typeof DisplayCacheVersionResponseSchema>;

export const SourceLibraryRowSchema = z
  .object({
    sourceId: z.string().min(1),
    projectId: z.string().min(1),
    sourceKind: z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']),
    latestRevisionId: z.string().min(1),
    latestRevisionSeq: z.number().int().min(1),
    latestRevisionKind: z.string().min(1),
    receivedAtMs: z.number().int().nonnegative(),
    evidenceSpanCount: z.number().int().nonnegative(),
    referencedOperationCount: z.number().int().nonnegative(),
    coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']),
  })
  .strict();
export type SourceLibraryRow = z.infer<typeof SourceLibraryRowSchema>;

export const SourceLibraryResponseSchema = z
  .object({
    projectId: z.string().min(1),
    rows: z.array(SourceLibraryRowSchema),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type SourceLibraryResponse = z.infer<typeof SourceLibraryResponseSchema>;

export const SourceLibraryChangesResponseSchema = z
  .object({
    projectId: z.string().min(1),
    watermark: z.number().int().nonnegative(),
    changes: z.array(z.object({
      kind: z.enum(['upsert', 'delete']),
      sourceId: z.string().min(1),
      row: SourceLibraryRowSchema.nullable(),
    }).strict()),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type SourceLibraryChangesResponse = z.infer<typeof SourceLibraryChangesResponseSchema>;

const EvidenceCoordinatesSchema = z.object({
  evidenceSpanId: z.string().min(1),
  sourceRevisionId: z.string().min(1),
  startUtf8Byte: z.number().int().nonnegative(),
  endUtf8Byte: z.number().int().nonnegative(),
  quoteSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  lineStart: z.number().int().min(1).nullable(),
  lineEnd: z.number().int().min(1).nullable(),
});

function evidenceRangeIsValid(value: {
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
}): boolean {
  return value.endUtf8Byte >= value.startUtf8Byte;
}

export const SourceDetailResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    sourceKind: z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']),
    projectId: z.string().min(1),
    latestRevision: z.object({
      sourceRevisionId: z.string().min(1),
      revisionSeq: z.number().int().min(1),
      revisionKind: z.string().min(1),
      receivedAtMs: z.number().int().nonnegative(),
    }).strict(),
    spans: z.array(EvidenceCoordinatesSchema.extend({
      role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'VERIFIED_OBSERVATION']),
      quote: z.string(),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' })),
    focusedSpan: EvidenceCoordinatesSchema.extend({
      role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'VERIFIED_OBSERVATION']),
      quote: z.string(),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' }).nullable(),
  })
  .strict();
export type SourceDetailResponse = z.infer<typeof SourceDetailResponseSchema>;

/** Metadata-only delete impact preview; no Source body or Evidence quote crosses this wire. */
export const SourceDeletePreviewResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    projectId: z.string().min(1),
    sourceGeneration: z.number().int().min(1),
    affectedCognitionCount: z.number().int().nonnegative(),
    successorCount: z.number().int().nonnegative(),
    retractionCount: z.number().int().nonnegative(),
    contextStopsImmediately: z.literal(true),
    physicalCleanup: z.literal('BACKGROUND'),
  })
  .strict();
export type SourceDeletePreviewResponse = z.infer<typeof SourceDeletePreviewResponseSchema>;

/** Confirmation binds the destructive action to the previewed Source generation. */
export const SourceDeleteCommandSchema = z
  .object({
    projectId: z.string().min(1),
    expectedSourceGeneration: z.number().int().min(1),
    confirm: z.literal(true),
  })
  .strict();
export type SourceDeleteCommand = z.infer<typeof SourceDeleteCommandSchema>;

/** Honest deletion receipt: the barrier is committed; physical cleanup may still be running. */
export const SourceDeleteResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    operationId: z.string().min(1),
    deletionGeneration: z.number().int().min(1),
    sourceGeneration: z.number().int().min(1),
    status: z.enum(['pending', 'completed', 'failed']),
    completed: z.boolean(),
    /** Support projection failure never changes the committed deletion outcome. */
    warningCode: z.literal('ACTIVITY_LOG_WRITE_FAILED').nullable(),
  })
  .strict();
export type SourceDeleteResponse = z.infer<typeof SourceDeleteResponseSchema>;

/** Content-free status survives physical Source erasure and is Project-scoped. */
export const SourceDeleteOperationResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    operationId: z.string().min(1),
    projectId: z.string().min(1),
    deletionGeneration: z.number().int().min(1),
    sourceGeneration: z.number().int().min(1),
    status: z.enum(['pending', 'completed', 'failed']),
    completed: z.boolean(),
    failure: z.object({
      participantName: z.string().min(1),
      errorCode: z.string().min(1),
      attempts: z.number().int().min(1),
    }).strict().nullable(),
  })
  .strict();
export type SourceDeleteOperationResponse = z.infer<typeof SourceDeleteOperationResponseSchema>;

export const SourceDeleteRetryCommandSchema = z
  .object({
    projectId: z.string().min(1),
    expectedDeletionGeneration: z.number().int().min(1),
  })
  .strict();
export type SourceDeleteRetryCommand = z.infer<typeof SourceDeleteRetryCommandSchema>;

export const WorkshopRowSchema = z
  .object({
    operationId: z.string().min(1),
    projectId: z.string().min(1),
    state: z.string().min(1),
    finalResult: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    resultRevisionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type WorkshopRow = z.infer<typeof WorkshopRowSchema>;

export const WorkshopResponseSchema = z
  .object({
    projectId: z.string().min(1),
    rows: z.array(WorkshopRowSchema),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type WorkshopResponse = z.infer<typeof WorkshopResponseSchema>;

export const WorkshopChangesResponseSchema = z
  .object({
    projectId: z.string().min(1),
    watermark: z.number().int().nonnegative(),
    changes: z.array(z.object({
      kind: z.enum(['upsert', 'delete']),
      operationId: z.string().min(1),
      row: WorkshopRowSchema.nullable(),
    }).strict()),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type WorkshopChangesResponse = z.infer<typeof WorkshopChangesResponseSchema>;

export const WorkshopDetailResponseSchema = z
  .object({
    operationId: z.string().min(1),
    state: z.string().min(1),
    finalResult: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    targetSpans: z.array(EvidenceCoordinatesSchema.extend({
      sourceId: z.string().min(1),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' })),
    interpretationCount: z.number().int().nonnegative(),
    interpretations: z.array(z.object({
      proposedType: z.string().min(1),
      proposedScope: z.string().min(1),
      allowedInfluence: z.array(z.string().min(1)),
      uncertainty: z.enum(['LOW', 'MEDIUM', 'HIGH']),
      persistence: z.enum(['DURABLE', 'TASK_LOCAL']),
    }).strict()),
  })
  .strict();
export type WorkshopDetailResponse = z.infer<typeof WorkshopDetailResponseSchema>;

export const HiveCellSchema = z
  .object({
    cognitionId: z.string().min(1),
    cognitiveRevisionId: z.string().min(1),
    projectId: z.string().min(1),
    title: z.string().min(1),
    cognitionType: z.string().min(1),
    effectiveScope: z.string().min(1),
    axialQ: z.number().int(),
    axialR: z.number().int(),
    tileQ: z.number().int(),
    tileR: z.number().int(),
    layoutVersion: z.number().int().min(1),
  })
  .strict();
export type HiveCell = z.infer<typeof HiveCellSchema>;

export const HiveEdgeSchema = z
  .object({
    cognitionId: z.string().min(1),
    relatedCognitionId: z.string().min(1),
    relation: z.enum(['NARROWS', 'CONTRADICTS']),
    relatedAxialQ: z.number().int().optional(),
    relatedAxialR: z.number().int().optional(),
    path: z.array(z.object({
      axialQ: z.number().int(),
      axialR: z.number().int(),
    }).strict()).min(2).optional(),
  })
  .strict();
export type HiveEdge = z.infer<typeof HiveEdgeSchema>;

export const HiveTileResponseSchema = z
  .object({
    projectId: z.string().min(1),
    layoutVersion: z.number().int().min(1),
    cells: z.array(HiveCellSchema).max(1200),
    edges: z.array(HiveEdgeSchema),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type HiveTileResponse = z.infer<typeof HiveTileResponseSchema>;

export const HiveChangesResponseSchema = z
  .object({
    projectId: z.string().min(1),
    watermark: z.number().int().nonnegative(),
    changes: z.array(z.object({
      kind: z.enum(['upsert', 'delete']),
      cognitionId: z.string().min(1),
      cell: HiveCellSchema.nullable(),
    }).strict()),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type HiveChangesResponse = z.infer<typeof HiveChangesResponseSchema>;

export const CognitionListResponseSchema = z
  .object({
    projectId: z.string().min(1),
    rows: z.array(HiveCellSchema),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type CognitionListResponse = z.infer<typeof CognitionListResponseSchema>;

export const CognitionDetailResponseSchema = z
  .object({
    cognitionId: z.string().min(1),
    cognitiveRevisionId: z.string().min(1),
    statement: z.string().min(1),
    type: z.string().min(1),
    effectiveScope: z.string().min(1),
    allowedInfluence: z.array(z.string().min(1)),
    sourceIds: z.array(z.string().min(1)),
    createdByOperationId: z.string().min(1),
    evidenceRefs: z.array(EvidenceCoordinatesSchema.extend({
      sourceId: z.string().min(1),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' })),
    /** Newest persisted decision Pack, or a same-Project Pack for on-demand evaluation. */
    contextPackId: z.string().min(1).nullable(),
  })
  .strict();
export type CognitionDetailResponse = z.infer<typeof CognitionDetailResponseSchema>;

const ContextReasonCodeViewSchema = z.enum([
  'INCLUDED_SCOPE_MATCH',
  'INCLUDED_TEMPORAL_MATCH',
  'INCLUDED_TASK_RELEVANT',
  'INCLUDED_USER_DIRECTIVE_PRIORITY',
  'EXCLUDED_SCOPE_MISMATCH',
  'EXCLUDED_NOT_YET_EFFECTIVE',
  'EXCLUDED_TEMPORALLY_EXPIRED',
  'EXCLUDED_RETRACTED',
  'EXCLUDED_DATA_INELIGIBLE',
  'EXCLUDED_SOURCE_DELETED',
  'EXCLUDED_INFLUENCE_NOT_APPLICABLE',
  'EXCLUDED_LOW_RELEVANCE',
  'EXCLUDED_TRUNCATED_BY_BUDGET',
  'TYPE_CAP_APPLIED',
  'SCOPE_CEILING_APPLIED',
  'DUPLICATE_REINFORCED',
  'SOURCE_ROLE_LIMIT_APPLIED',
  'QUERY_TRUNCATED',
]);

export const ContextPackExplanationResponseSchema = z
  .object({
    packId: z.string().min(1),
    packIdentity: z.string().min(1),
    runId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    projectId: z.string().min(1),
    evaluatedAtMs: z.number().int().nonnegative(),
    status: z.enum(['FROZEN', 'HISTORICAL_DECISION_UNAVAILABLE']),
    truncated: z.boolean(),
    decisions: z.array(z.object({
      cognitionId: z.string().min(1).nullable(),
      cognitiveRevisionId: z.string().min(1).nullable(),
      outcome: z.enum(['INCLUDED', 'EXCLUDED']),
      reasonCodes: z.array(ContextReasonCodeViewSchema).min(1).max(16),
      item: z.object({
        cognitionId: z.string().min(1),
        cognitiveRevisionId: z.string().min(1),
        statement: z.string().min(1),
        type: z.string().min(1),
        effectiveScope: z.string().min(1),
        allowedInfluence: z.array(z.string().min(1)),
      }).strict().nullable(),
    }).strict()).max(100),
  })
  .strict();
export type ContextPackExplanationResponse = z.infer<typeof ContextPackExplanationResponseSchema>;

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
    previousValue: z.number().int().nullable(),
    expectedRevision: z.number().int().nonnegative(),
    appliedRevision: z.number().int().nonnegative(),
    applyMode: z.enum(['HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED']),
    result: z.enum(['applied', 'rejected']),
    reasonCode: z.enum([
      'APPLIED',
      'VALUE_INVALID',
      'REVISION_CONFLICT',
      'HISTORICAL_REJECTED_REASON_UNAVAILABLE',
    ]),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ConfigurationRevisionView = z.infer<typeof ConfigurationRevisionViewSchema>;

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
    })
    .strict(),
}).strict();
export type F1DiagnosticsResponse = z.infer<typeof F1DiagnosticsResponseSchema>;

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

/** The browser explicit cognition command (F1-10): session + CSRF guarded. */
export const BrowserCognitionCommandRequestSchema = z
  .object({
    operation: z.enum(['REMEMBER', 'DISTILL', 'CORRECT', 'FORGET', 'CHANGE_SCOPE']),
    commandText: z.string().min(1).max(2000),
    projectId: z.string().min(1),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(16).nullable().default(null),
    exactQuote: z.string().min(1).max(2000).nullable().default(null),
    cognitionId: z.string().min(1).nullable().default(null),
    requestedScope: EffectiveCognitionScopeSchema.nullable().default(null),
    scopeAgentRegistrationId: z.string().min(1).nullable().default(null),
    /** The browser scope dialog's explicit confirmation, never an MCP flag. */
    scopeConfirmation: z.literal(true).nullable().default(null),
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
    const direct =
      command.operation === 'CORRECT' ||
      command.operation === 'FORGET' ||
      command.operation === 'CHANGE_SCOPE';
    if (direct && command.cognitionId === null) {
      context.addIssue({
        code: 'custom',
        path: ['cognitionId'],
        message: 'a direct cognition command requires a cognition id',
      });
    }
    if (direct && (command.evidenceRefs !== null || command.exactQuote !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['evidenceRefs'],
        message: 'a direct cognition command cannot carry an evidence target',
      });
    }
    if (!direct && command.cognitionId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['cognitionId'],
        message: 'an evidence command cannot target a cognition id',
      });
    }
    if (command.operation === 'CHANGE_SCOPE' && command.requestedScope === null) {
      context.addIssue({
        code: 'custom',
        path: ['requestedScope'],
        message: 'a scope change requires the requested effective scope',
      });
    }
    if (command.operation !== 'CHANGE_SCOPE' && command.requestedScope !== null) {
      context.addIssue({
        code: 'custom',
        path: ['requestedScope'],
        message: 'only a scope change carries an effective scope',
      });
    }
    if (command.operation !== 'CHANGE_SCOPE' && command.scopeAgentRegistrationId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['scopeAgentRegistrationId'],
        message: 'only a scope change carries an agent registration',
      });
    }
    if (
      command.scopeConfirmation !== null &&
      (command.operation !== 'CHANGE_SCOPE' || command.requestedScope !== 'USER_GLOBAL')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scopeConfirmation'],
        message: 'only a user-global scope change may carry a browser scope confirmation',
      });
    }
    if (
      command.operation === 'CHANGE_SCOPE' &&
      command.requestedScope === 'USER_GLOBAL' &&
      command.scopeConfirmation === null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scopeConfirmation'],
        message: 'a browser user-global scope change requires explicit confirmation',
      });
    }
    if (
      command.requestedScope === 'PROJECT_AGENT' &&
      command.scopeAgentRegistrationId === null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scopeAgentRegistrationId'],
        message: 'a project-agent scope requires an agent registration',
      });
    }
    if (
      command.requestedScope !== null &&
      command.requestedScope !== 'PROJECT_AGENT' &&
      command.scopeAgentRegistrationId !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scopeAgentRegistrationId'],
        message: 'only a project-agent scope carries an agent registration',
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
