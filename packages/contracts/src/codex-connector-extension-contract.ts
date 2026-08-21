import { z } from 'zod';
import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  CognitionCommandKindSchema,
  refineCognitionCommandIntent,
  type CognitionCommandKind,
} from './cognition-command-contract.js';

/** Codex-only routes that have no meaningful cross-Agent normalization. */
export const CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION = 1;

const NonEmptyTextSchema = z.string().min(1).max(4_096);

/** Canonical wire representation of a platform process creation marker. */
export function canonicalProcessStartMarker(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export const CodexHostProcessIdentitySchema = z
  .object({
    pid: z.number().int().min(2).max(0xffff_ffff),
    startedAt: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => value === canonicalProcessStartMarker(value), {
        message: 'process start marker must use canonical whitespace',
      }),
  })
  .strict();
export type CodexHostProcessIdentity = z.infer<typeof CodexHostProcessIdentitySchema>;

export const CodexSessionEndWatchRequestSchema = z
  .object({
    connectorInstallationId: NonEmptyTextSchema,
    nativeSessionId: NonEmptyTextSchema,
    hostProcess: CodexHostProcessIdentitySchema,
  })
  .strict();
export type CodexSessionEndWatchRequest = z.infer<typeof CodexSessionEndWatchRequestSchema>;

export const CodexSessionEndWatchResponseSchema = z
  .object({
    extensionVersion: z.literal(CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION),
    outcome: z.enum(['WATCHING', 'ALREADY_WATCHING', 'WATCH_REPLACED', 'ENDED', 'NO_ACTIVE_SESSION']),
  })
  .strict();
export type CodexSessionEndWatchResponse = z.infer<typeof CodexSessionEndWatchResponseSchema>;

export const CodexCognitionOperationSchema = CognitionCommandKindSchema;
export type CodexCognitionOperation = CognitionCommandKind;

export const CodexCognitionCommandRequestSchema = z
  .object({
    connectorInstallationId: NonEmptyTextSchema,
    operation: CodexCognitionOperationSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    evidenceRefs: z.array(NonEmptyTextSchema).min(1).max(COGNITION_COMMAND_TARGET_REFS_MAX).nullable(),
    exactQuote: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS).nullable(),
    cognitionId: NonEmptyTextSchema.nullable().default(null),
    cwdHint: NonEmptyTextSchema.nullable(),
    idempotencyKey: z.string().min(1).max(COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS),
    bridgeRequestId: NonEmptyTextSchema,
  })
  .strict()
  .superRefine((request, context) => refineCognitionCommandIntent(request, context));
export type CodexCognitionCommandRequest = z.infer<typeof CodexCognitionCommandRequestSchema>;

export const CodexCognitionFinalResultSchema = z.enum([
  'SAVED',
  'SAVED_WITH_LIMITS',
  'NO_CHANGE',
  'NEEDS_TARGET',
  'MODEL_SETUP_REQUIRED',
  'MODEL_PERMISSION_REQUIRED',
  'CONFLICT_RETRY_REQUIRED',
  'REFUSED',
  'FAILED',
]);
export type CodexCognitionFinalResult = z.infer<typeof CodexCognitionFinalResultSchema>;

const CognitionResultFieldsSchema = z
  .object({
    operationId: NonEmptyTextSchema.nullable(),
    commandId: NonEmptyTextSchema.nullable(),
    finalResult: CodexCognitionFinalResultSchema.nullable(),
    cognitionId: NonEmptyTextSchema.nullable(),
    detailCode: NonEmptyTextSchema.nullable(),
    userAction: z.object({ zh: NonEmptyTextSchema, en: NonEmptyTextSchema }).strict().nullable(),
  })
  .strict();

export const CodexCognitionCommandResponseSchema = CognitionResultFieldsSchema.extend({
  extensionVersion: z.literal(CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION),
  outcome: z.enum(['FINAL', 'PROCESSING', 'AGENT_DISABLED']),
}).strict();
export type CodexCognitionCommandResponse = z.infer<typeof CodexCognitionCommandResponseSchema>;

export const CodexCognitionCommandStatusRequestSchema = z
  .object({
    connectorInstallationId: NonEmptyTextSchema,
    operationId: NonEmptyTextSchema,
  })
  .strict();
export type CodexCognitionCommandStatusRequest = z.infer<typeof CodexCognitionCommandStatusRequestSchema>;

export const CodexCognitionCommandStatusResponseSchema = CognitionResultFieldsSchema.extend({
  extensionVersion: z.literal(CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION),
  outcome: z.enum(['FINAL', 'PROCESSING', 'OPERATION_UNKNOWN', 'AGENT_DISABLED']),
}).strict();
export type CodexCognitionCommandStatusResponse = z.infer<typeof CodexCognitionCommandStatusResponseSchema>;
