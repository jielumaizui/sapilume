import { z } from 'zod';
import { SOURCE_IMPORT_FORMATS } from '../../../modules/source-evidence/source-import-formats.js';
import { SourceKindSchema } from '../../../modules/source-evidence/source-kind-contract.js';
import { DataUseOverviewSchema } from './data-lifecycle.js';
import { ReadModelMetaSchema } from './read-model.js';

/** The importable file formats, owned by the SourceEvidence parser registry. */
export { SOURCE_IMPORT_FORMATS };
export const SOURCE_IMPORT_ACCEPT = [
  ...SOURCE_IMPORT_FORMATS.map((format) => `.${format.fileExtension}`),
  ...new Set(SOURCE_IMPORT_FORMATS.flatMap((format) => format.mediaTypes)),
].join(',');

const SourceOrganizationNameCommandSchema = z
  .string()
  .max(512)
  .refine((value) => {
    const bytes = new TextEncoder().encode(value.trim()).byteLength;
    return bytes >= 1 && bytes <= 512;
  }, 'the normalized name must be 1-512 UTF-8 bytes');

export const SourceFileImportResponseSchema = z
  .object({
    outcome: z.enum(['COMMITTED', 'REPLAYED']),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    mode: z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']),
    distillationOperationId: z.string().min(1).nullable(),
    originalSha256: z.string().min(1),
    originalByteLength: z.number().int().nonnegative(),
    canonicalSha256: z.string().min(1),
    canonicalByteLength: z.number().int().nonnegative(),
    transformCode: z.enum(['IDENTITY', 'UTF8_BOM_STRIPPED', 'PARSED']),
    dataUses: z.array(DataUseOverviewSchema),
  })
  .strict();
export type SourceFileImportResponse = z.infer<typeof SourceFileImportResponseSchema>;

export const SourceLibraryRowSchema = z
  .object({
    sourceId: z.string().min(1),
    sourceKind: SourceKindSchema,
    originAgentId: z.string().min(1).nullable(),
    latestRevisionId: z.string().min(1),
    latestRevisionSeq: z.number().int().min(1),
    latestRevisionKind: z.string().min(1),
    displayName: z.string().min(1).nullable(),
    folderId: z.string().min(1).nullable(),
    folderPath: z.string().min(1).nullable(),
    organizationRevision: z.number().int().min(1),
    receivedAtMs: z.number().int().nonnegative(),
    sourceGeneration: z.number().int().min(1),
    lifecycleState: z.enum(['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED']),
    evidenceSpanCount: z.number().int().nonnegative(),
    referencedOperationCount: z.number().int().nonnegative(),
    coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']),
  })
  .strict();

export const SourceLibraryResponseSchema = z
  .object({
    rows: z.array(SourceLibraryRowSchema).max(120),
    totalCount: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).nullable(),
    exactQuoteReadiness: z.enum(['CURRENT', 'UPDATING', 'FAILED']),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type SourceLibraryResponse = z.infer<typeof SourceLibraryResponseSchema>;

export const EvidenceCoordinatesSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().positive(),
    quoteSha256: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/u),
    lineStart: z.number().int().min(1).nullable(),
    lineEnd: z.number().int().min(1).nullable(),
  })
  .strict();

export const SourceDetailResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    sourceKind: SourceKindSchema,
    sourceGeneration: z.number().int().min(1),
    lifecycleState: z.enum(['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED']),
    organization: z
      .object({
        displayName: z.string().min(1).max(512).nullable(),
        folderId: z.string().min(1).nullable(),
        organizationRevision: z.number().int().min(1),
      })
      .strict()
      .nullable(),
    latestRevision: z
      .object({
        sourceRevisionId: z.string().min(1),
        revisionSeq: z.number().int().min(1),
        revisionKind: z.string().min(1),
        receivedAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    /** Content-free parse facts of the latest FILE representation; null otherwise. */
    representation: z
      .object({
        parserId: z.string().min(1),
        parserVersion: z.number().int().min(1),
        warnings: z.array(z.string().min(1)),
      })
      .strict()
      .nullable(),
    web: z
      .object({
        provenance: z.enum(['LIVE_RECEIPT', 'PORTABLE_UNTRUSTED']),
        canonicalUrl: z.string().url(),
        retrievedAtMs: z.number().int().nonnegative(),
        publishedAtMs: z.number().int().nonnegative().nullable(),
        author: z.string().nullable(),
        publisher: z.string().nullable(),
        licensingClass: z.literal('DECLARED_CC0').nullable(),
        retentionClass: z.literal('EXCERPT'),
        expiresAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    /** The native conversation identity of an AGENT_CONVERSATION Source; null otherwise. */
    conversation: z
      .object({
        agentRegistrationId: z.string().min(1),
        connectorInstallationId: z.string().min(1),
        nativeSessionId: z.string().min(1),
      })
      .strict()
      .nullable(),
    spans: z
      .array(
        EvidenceCoordinatesSchema.extend({
          role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND']),
          quote: z.string(),
        }).strict(),
      )
      .max(101),
    evidenceSpanCount: z.number().int().nonnegative(),
    nextSpanCursor: z.string().min(1).nullable(),
    focusedSpanId: z.string().min(1).nullable(),
  })
  .strict();
export type SourceDetailResponse = z.infer<typeof SourceDetailResponseSchema>;

export const SourceFolderSchema = z
  .object({
    folderId: z.string().min(1),
    parentFolderId: z.string().min(1).nullable(),
    displayName: z.string().min(1).max(512),
    folderRevision: z.number().int().min(1),
  })
  .strict();
export type SourceFolder = z.infer<typeof SourceFolderSchema>;
export const SourceFoldersResponseSchema = z.object({ folders: z.array(SourceFolderSchema) }).strict();
export type SourceFoldersResponse = z.infer<typeof SourceFoldersResponseSchema>;
export const CreateSourceFolderCommandSchema = z
  .object({
    parentFolderId: z.string().min(1).nullable(),
    displayName: SourceOrganizationNameCommandSchema,
  })
  .strict();
export const UpdateSourceFolderCommandSchema = CreateSourceFolderCommandSchema.extend({
  expectedFolderRevision: z.number().int().min(1),
}).strict();
export const DeleteSourceFolderCommandSchema = z
  .object({
    expectedFolderRevision: z.number().int().min(1),
  })
  .strict();
export const OrganizeSourceCommandSchema = z
  .object({
    displayName: SourceOrganizationNameCommandSchema.nullable(),
    folderId: z.string().min(1).nullable(),
    expectedOrganizationRevision: z.number().int().min(1),
  })
  .strict();
export const SourceOrganizationResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    displayName: z.string().min(1).max(512).nullable(),
    folderId: z.string().min(1).nullable(),
    organizationRevision: z.number().int().min(1),
  })
  .strict();
export type SourceOrganizationResponse = z.infer<typeof SourceOrganizationResponseSchema>;
export const SourceFolderDeleteResponseSchema = z
  .object({
    deleted: z.literal(true),
    reparentedFolders: z.array(SourceFolderSchema),
  })
  .strict();
export type SourceFolderDeleteResponse = z.infer<typeof SourceFolderDeleteResponseSchema>;

export const SourceDeletePreviewItemSchema = z
  .object({
    ordinal: z.number().int().nonnegative(),
    cognitionId: z.string().min(1),
    currentRevisionId: z.string().min(1),
    cognitionType: z.string().min(1),
    statementExcerpt: z.string().max(512),
    action: z.literal('RETRACT'),
    provenanceHealth: z.enum(['HEALTHY', 'DEGRADED', 'MISSING']),
    basisCount: z.number().int().positive(),
  })
  .strict();
export type SourceDeletePreviewItem = z.infer<typeof SourceDeletePreviewItemSchema>;

export const SourceDeletePreviewCommandSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('DELETE_SOURCE_KEEP_COGNITION'),
      expectedSourceGeneration: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal('DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'),
      requestId: z.string().min(1).max(256),
      expectedSourceGeneration: z.number().int().min(1),
    })
    .strict(),
]);
export const SourceDeletePreviewResponseSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('DELETE_SOURCE_KEEP_COGNITION'),
      sourceId: z.string().min(1),
      sourceGeneration: z.number().int().min(1),
      cognitionPolicy: z.literal('KEEP_COGNITION'),
      provenanceAfterDeletion: z.literal('DEGRADED_OR_MISSING'),
      physicalCleanup: z.literal('BACKGROUND'),
    })
    .strict(),
  z
    .object({
      mode: z.literal('DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'),
      previewId: z.string().min(1),
      sourceId: z.string().min(1),
      sourceDisplayName: z.string().min(1).max(512).nullable(),
      sourceGeneration: z.number().int().min(1),
      deletionGeneration: z.number().int().nonnegative(),
      cognitionWatermark: z.number().int().nonnegative(),
      currentHeadDigest: z.string().regex(/^[0-9a-f]{64}$/u),
      candidateDigest: z.string().regex(/^[0-9a-f]{64}$/u),
      candidateCount: z.number().int().nonnegative().max(50_000),
      candidateBytes: z
        .number()
        .int()
        .nonnegative()
        .max(32 * 1024 * 1024),
      deleteCount: z.number().int().nonnegative().max(50_000),
      degradeCount: z.number().int().nonnegative(),
      keepCount: z.number().int().nonnegative(),
      createdAtMs: z.number().int().nonnegative(),
      expiresAtMs: z.number().int().positive(),
      items: z.array(SourceDeletePreviewItemSchema).max(100),
      nextOrdinal: z.number().int().nonnegative().nullable(),
    })
    .strict(),
]);
export type SourceDeletePreviewResponse = z.infer<typeof SourceDeletePreviewResponseSchema>;
export const SourceDeletePreviewItemsResponseSchema = z
  .object({
    items: z.array(SourceDeletePreviewItemSchema).max(100),
    nextOrdinal: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type SourceDeletePreviewItemsResponse = z.infer<typeof SourceDeletePreviewItemsResponseSchema>;
export const SourceDeleteCommandSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('DELETE_SOURCE_KEEP_COGNITION'),
      expectedSourceGeneration: z.number().int().min(1),
      confirm: z.literal(true),
    })
    .strict(),
  z
    .object({
      mode: z.literal('DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'),
      previewId: z.string().min(1),
      confirm: z.literal(true),
    })
    .strict(),
]);
export const SourceDeleteResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    operationId: z.string().min(1),
    deletionGeneration: z.number().int().min(1),
    sourceGeneration: z.number().int().min(1),
    status: z.enum(['pending', 'completed', 'failed']),
    completed: z.boolean(),
    warningCode: z.literal('ACTIVITY_LOG_WRITE_FAILED').nullable(),
  })
  .strict();
export type SourceDeleteResponse = z.infer<typeof SourceDeleteResponseSchema>;
export const SourceDeleteOperationResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    operationId: z.string().min(1),
    operationKind: z.enum(['DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS']),
    deletionGeneration: z.number().int().min(1),
    sourceGeneration: z.number().int().min(1),
    status: z.enum(['pending', 'completed', 'failed']),
    completed: z.boolean(),
    failure: z
      .object({
        participantName: z.string().min(1),
        errorCode: z.string().min(1),
        attempts: z.number().int().min(1),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type SourceDeleteOperationResponse = z.infer<typeof SourceDeleteOperationResponseSchema>;
export const SourceDeleteRetryCommandSchema = z
  .object({
    expectedDeletionGeneration: z.number().int().min(1),
  })
  .strict();
