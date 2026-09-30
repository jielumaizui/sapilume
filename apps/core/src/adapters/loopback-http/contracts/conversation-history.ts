import { z } from 'zod';

/** Conversation history wire contract (P2-01D Part 2): browser-facing typed views and commands. */

export const ConversationHistoryStreamStateSchema = z.enum(['ACTIVE', 'COMPLETED']);
export type ConversationHistoryStreamStateView = z.infer<typeof ConversationHistoryStreamStateSchema>;

export const ConversationHistoryFidelitySchema = z.enum(['ORIGINAL_COMPLETE', 'ORIGINAL_PARTIAL', 'COMPRESSED', 'UNAVAILABLE']);
export type ConversationHistoryFidelityView = z.infer<typeof ConversationHistoryFidelitySchema>;

export const ConversationHistoryRangeImportStateSchema = z.enum(['PENDING', 'AWAITING_CONFIRMATION', 'IMPORTED', 'SKIPPED_UNAVAILABLE']);
export type ConversationHistoryRangeImportStateView = z.infer<typeof ConversationHistoryRangeImportStateSchema>;

export const HistoryImportOperationStateSchema = z.enum(['PENDING', 'RUNNING', 'COMPLETED', 'REVOKED', 'FAILED']);
export type HistoryImportOperationStateView = z.infer<typeof HistoryImportOperationStateSchema>;

export const ConversationHistoryStreamViewSchema = z
  .object({
    historyStreamId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    surfaceId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    readerId: z.string().min(1),
    readerVersion: z.number().int().min(1),
    state: ConversationHistoryStreamStateSchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ConversationHistoryStreamView = z.infer<typeof ConversationHistoryStreamViewSchema>;

export const ConversationHistoryRangeViewSchema = z
  .object({
    historyRangeId: z.string().min(1),
    nativeRangeKey: z.string().min(1),
    rangeSeq: z.number().int().nonnegative(),
    fidelity: ConversationHistoryFidelitySchema,
    missingReason: z.string().min(1).nullable(),
    compressionSource: z.string().min(1).nullable(),
    estimatedLossNote: z.string().min(1).nullable(),
    plannedEventCount: z.number().int().nonnegative(),
    importedEventCount: z.number().int().nonnegative(),
    importState: ConversationHistoryRangeImportStateSchema,
    importOperationId: z.string().min(1).nullable(),
  })
  .strict();
export type ConversationHistoryRangeView = z.infer<typeof ConversationHistoryRangeViewSchema>;

export const ConversationHistoryStreamsResponseSchema = z
  .object({
    streams: z.array(ConversationHistoryStreamViewSchema),
    nextCursor: z.string().min(1).nullable(),
  })
  .strict();
export type ConversationHistoryStreamsResponse = z.infer<typeof ConversationHistoryStreamsResponseSchema>;

export const DiscoverConversationHistorySessionsCommandSchema = z
  .object({
    agentRegistrationId: z.string().min(1),
  })
  .strict();
export const DiscoverConversationHistorySessionsResponseSchema = z
  .object({
    discoveredSessionCount: z.number().int().nonnegative(),
    readerDriftSessionCount: z.number().int().nonnegative(),
  })
  .strict();
export type DiscoverConversationHistorySessionsResponse = z.infer<typeof DiscoverConversationHistorySessionsResponseSchema>;

export const DiscoverConversationHistoryRangesCommandSchema = z
  .object({
    restart: z.boolean(),
  })
  .strict();
export const DiscoverConversationHistoryRangesResponseSchema = z
  .object({
    stream: ConversationHistoryStreamViewSchema,
    upserted: z.number().int().nonnegative(),
    complete: z.boolean(),
  })
  .strict();
export type DiscoverConversationHistoryRangesResponse = z.infer<typeof DiscoverConversationHistoryRangesResponseSchema>;

export const ConversationHistoryStreamDetailResponseSchema = z
  .object({
    stream: ConversationHistoryStreamViewSchema,
    ranges: z.array(ConversationHistoryRangeViewSchema).max(101),
    nextCursor: z.string().min(1).nullable(),
    totalRanges: z.number().int().nonnegative(),
  })
  .strict();
export type ConversationHistoryStreamDetailResponse = z.infer<typeof ConversationHistoryStreamDetailResponseSchema>;

export const CreateHistoryImportPreviewCommandSchema = z
  .object({
    requestId: z.string().min(1).max(200),
  })
  .strict();
export type CreateHistoryImportPreviewCommand = z.infer<typeof CreateHistoryImportPreviewCommandSchema>;

/** Content-free display facts of one previewed COMPRESSED range. */
export const HistoryImportPreviewDisplayRangeSchema = z
  .object({
    nativeRangeKey: z.string().min(1),
    fidelity: ConversationHistoryFidelitySchema,
    missingReason: z.string().min(1).nullable(),
    compressionSource: z.string().min(1).nullable(),
    estimatedLossNote: z.string().min(1).nullable(),
    plannedEventCount: z.number().int().nonnegative(),
  })
  .strict();

export const HistoryImportPreviewDisplaySchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    surfaceId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    ranges: z.array(HistoryImportPreviewDisplayRangeSchema),
  })
  .strict();
export type HistoryImportPreviewDisplayView = z.infer<typeof HistoryImportPreviewDisplaySchema>;

export const HistoryImportPreviewViewSchema = z
  .object({
    previewId: z.string().min(1),
    requestId: z.string().min(1),
    historyStreamId: z.string().min(1),
    rangeSetDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    compressedRangeCount: z.number().int().min(1),
    plannedEventCount: z.number().int().nonnegative(),
    display: HistoryImportPreviewDisplaySchema,
    status: z.enum(['ACTIVE', 'CONFIRMED', 'EXPIRED']),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    importOperationId: z.string().min(1).nullable(),
  })
  .strict();
export type HistoryImportPreviewView = z.infer<typeof HistoryImportPreviewViewSchema>;

export const HistoryImportOperationViewSchema = z
  .object({
    operationId: z.string().min(1),
    historyStreamId: z.string().min(1),
    state: HistoryImportOperationStateSchema,
    plannedEventCount: z.number().int().nonnegative(),
    importedEventCount: z.number().int().nonnegative(),
    lastErrorCode: z.string().min(1).nullable(),
    startedAtMs: z.number().int().nonnegative().nullable(),
    finishedAtMs: z.number().int().nonnegative().nullable(),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type HistoryImportOperationView = z.infer<typeof HistoryImportOperationViewSchema>;

export const HistoryImportPreviewResponseSchema = z
  .object({
    preview: HistoryImportPreviewViewSchema,
  })
  .strict();
export type HistoryImportPreviewResponse = z.infer<typeof HistoryImportPreviewResponseSchema>;

export const ConfirmHistoryImportPreviewCommandSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type ConfirmHistoryImportPreviewCommand = z.infer<typeof ConfirmHistoryImportPreviewCommandSchema>;

export const ConfirmHistoryImportPreviewResponseSchema = z
  .object({
    preview: HistoryImportPreviewViewSchema,
    operation: HistoryImportOperationViewSchema,
  })
  .strict();
export type ConfirmHistoryImportPreviewResponse = z.infer<typeof ConfirmHistoryImportPreviewResponseSchema>;

export const RequestHistoryImportCommandSchema = z
  .object({
    historyRangeIds: z.array(z.string().min(1)).min(1).max(200),
  })
  .strict();
export type RequestHistoryImportCommand = z.infer<typeof RequestHistoryImportCommandSchema>;

export const HistoryImportOperationResponseSchema = z
  .object({
    operation: HistoryImportOperationViewSchema,
  })
  .strict();
export type HistoryImportOperationResponse = z.infer<typeof HistoryImportOperationResponseSchema>;
