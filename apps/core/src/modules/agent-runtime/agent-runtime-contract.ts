import { z } from 'zod';
import type { ContextSelectionPolicy } from '../context/context-contract.js';

export const RunSuggestionReasonSchema = z.enum(['DELIVERY_ACCESS_UNAVAILABLE', 'CONTEXT_ATTEMPT_FAILED', 'EVIDENCE_GAP_OR_CONFLICT']);
export type RunSuggestionReason = z.infer<typeof RunSuggestionReasonSchema>;

/** AgentRuntime coordination records. No prompt content is ever stored. */
export const RunCoordinationRecordSchema = z
  .object({
    runId: z.string().min(1),
    runKey: z.string().min(1),
    turnId: z.string().min(1),
    restoreEpoch: z.number().int().nonnegative(),
    revision: z.number().int().min(1),
    fidelity: z.literal('TURN_BOUNDED'),
    agentRegistrationId: z.string().min(1),
    connectorInstallationId: z.string().min(1),
    agentSessionGeneration: z.number().int().min(1),
    nativeSessionId: z.string(),
    nativeTurnId: z.string(),
    initialContextEligible: z.boolean(),
    contextPermissionGeneration: z.number().int().nonnegative(),
    deletionGenerationObserved: z.number().int().nonnegative(),
    conversationCaptureGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    refreshLimit: z.number().int().min(0).max(2),
    contextConfigRevision: z.number().int().nonnegative(),
    contextTimeoutMs: z.number().int().min(250).max(1500),
    contextMaxItems: z.number().int().min(1).max(20),
    contextMaxChars: z.number().int().min(256).max(2200),
    policyCandidateId: z.string().nullable(),
    policyEvaluationId: z.string().nullable(),
    policyValidityGeneration: z.number().int().positive().nullable(),
    policyPayloadDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .nullable(),
    policyExpiresAtMs: z.number().int().nonnegative().nullable(),
    modelSwitchRevision: z.number().int().nonnegative().default(0),
    observability: z.enum(['OBSERVABLE', 'UNOBSERVABLE']),
    state: z.enum(['OPEN', 'ENDED']),
    stopObservedAtMs: z.number().int().nonnegative().nullable(),
    closeReason: z.enum(['NATIVE_TURN_END', 'USER_END_COORDINATION', 'RESTORE', 'LEGACY_TERMINAL']).nullable(),
    runStopResult: z.string().nullable(),
    endCommandId: z.string().uuid().nullable().default(null),
    dismissedReasons: z
      .array(RunSuggestionReasonSchema)
      .max(3)
      .refine((reasons) => new Set(reasons).size === reasons.length)
      .default([]),
    createdAtMs: z.number().int().nonnegative(),
    lastObservedAtMs: z.number().int().nonnegative(),
    closedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((record, context) => {
    if (
      [record.policyCandidateId, record.policyEvaluationId, record.policyValidityGeneration, record.policyPayloadDigest, record.policyExpiresAtMs].some(
        (value) => value === null,
      ) &&
      [record.policyCandidateId, record.policyEvaluationId, record.policyValidityGeneration, record.policyPayloadDigest, record.policyExpiresAtMs].some(
        (value) => value !== null,
      )
    ) {
      context.addIssue({ code: 'custom', message: 'policy snapshot fields must be all present or all absent' });
    }
    if ((record.nativeSessionId.length === 0 || record.nativeTurnId.length === 0) && !record.runKey.startsWith('legacy:')) {
      context.addIssue({ code: 'custom', message: 'only read-only legacy Runs may have incomplete native identity' });
    }
  });
export type RunCoordinationRecord = z.infer<typeof RunCoordinationRecordSchema>;

export const ContextDeliveryOutcomeSchema = z.enum(['PREPARED', 'EMPTY', 'TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED']);
export const CommittedContextDeliveryOutcomeSchema = ContextDeliveryOutcomeSchema;
export type CommittedContextDeliveryOutcome = z.infer<typeof CommittedContextDeliveryOutcomeSchema>;

export const ContextDeliveryResultSchema = z
  .object({
    exposureId: z.string().min(1),
    runId: z.string().min(1),
    outcome: CommittedContextDeliveryOutcomeSchema,
    detailCode: z.string().min(1).nullable(),
    contextPackIdentity: z.string().min(1).nullable(),
    durationMs: z.number().int().nonnegative(),
    handoff: z.enum(['NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED']),
  })
  .strict()
  .superRefine((result, context) => {
    const carriesPack = result.outcome === 'PREPARED' || result.outcome === 'EMPTY';
    if (carriesPack !== (result.contextPackIdentity !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['contextPackIdentity'],
        message: carriesPack ? 'a delivered Context result requires a pack identity' : 'a non-delivery Context result cannot carry a pack identity',
      });
    }
  });
export type ContextDeliveryResult = z.infer<typeof ContextDeliveryResultSchema>;

export const ContextExposureRecordSchema = z
  .object({
    exposureId: z.string().min(1),
    runId: z.string().min(1),
    requestId: z.string().min(1),
    attemptNo: z.number().int().min(1).max(3),
    requestKind: z.enum(['INITIAL', 'EXPLICIT_REFRESH']),
    status: z.enum(['PREPARING', 'SETTLED']),
    outcome: CommittedContextDeliveryOutcomeSchema.nullable(),
    detailCode: z.string().min(1).nullable(),
    contextPackIdentity: z.string().min(1).nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    handoff: z.enum(['NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED']),
    createdAtMs: z.number().int().nonnegative(),
    settledAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((record, context) => {
    const settled = record.status === 'SETTLED';
    if (settled !== (record.outcome !== null && record.durationMs !== null && record.settledAtMs !== null)) {
      context.addIssue({ code: 'custom', message: 'Exposure settlement fields do not match status' });
    }
  });
export type ContextExposureRecord = z.infer<typeof ContextExposureRecordSchema>;

const RunFactLinkShape = {
  linkId: z.string().min(1),
  exposureId: z.string().min(1).nullable(),
  kind: z.enum(['SOURCE_TURN', 'SOURCE_RESULT', 'CONTEXT_COGNITION', 'USER_FEEDBACK']),
  sourceId: z.string().min(1).nullable(),
  sourceRevisionId: z.string().min(1).nullable(),
  evidenceSpanId: z.string().min(1).nullable(),
  nativeSessionId: z.string().min(1).nullable(),
  nativeTurnId: z.string().min(1).nullable(),
  cognitionId: z.string().min(1).nullable(),
  cognitiveRevisionId: z.string().min(1).nullable(),
  ordinal: z.number().int().min(0).max(19).nullable(),
  commandId: z.string().uuid().nullable().default(null),
  createdAtMs: z.number().int().nonnegative(),
} as const;

function validateRunFactLink(record: z.infer<z.ZodObject<typeof RunFactLinkShape>>, context: z.RefinementCtx): void {
  const sourceBranch = record.kind === 'SOURCE_TURN' || record.kind === 'SOURCE_RESULT';
  const sourceFieldsPresent = record.sourceId !== null && record.sourceRevisionId !== null && record.evidenceSpanId !== null;
  const sourceFieldsAbsent = record.sourceId === null && record.sourceRevisionId === null && record.evidenceSpanId === null;
  const nativeFieldsPresent = record.nativeSessionId !== null && record.nativeTurnId !== null;
  const nativeFieldsAbsent = record.nativeSessionId === null && record.nativeTurnId === null;
  const contextFieldsPresent = record.exposureId !== null && record.cognitionId !== null && record.cognitiveRevisionId !== null && record.ordinal !== null;
  const valid = sourceBranch
    ? record.exposureId === null &&
      sourceFieldsPresent &&
      nativeFieldsPresent &&
      record.cognitionId === null &&
      record.cognitiveRevisionId === null &&
      record.ordinal === null &&
      record.commandId === null
    : record.kind === 'USER_FEEDBACK'
      ? sourceFieldsPresent &&
        nativeFieldsAbsent &&
        record.cognitionId === null &&
        record.cognitiveRevisionId === null &&
        record.ordinal === null &&
        record.commandId !== null
      : sourceFieldsAbsent && nativeFieldsAbsent && contextFieldsPresent && record.commandId === null;
  if (!valid) context.addIssue({ code: 'custom', message: 'Run fact fields do not match kind' });
}

export const RunFactLinkViewSchema = z.object(RunFactLinkShape).strict().superRefine(validateRunFactLink);

export const RunFactLinkRecordSchema = z
  .object({ runId: z.string().min(1), ...RunFactLinkShape })
  .strict()
  .superRefine(validateRunFactLink);
export type RunFactLinkRecord = z.infer<typeof RunFactLinkRecordSchema>;

export interface RunHistoryPage {
  readonly runs: readonly RunCoordinationRecord[];
  readonly nextCursor: { readonly createdAtMs: number; readonly runId: string } | null;
}

export interface RunInspection {
  readonly run: RunCoordinationRecord;
  readonly exposures: readonly ContextExposureRecord[];
  readonly facts: readonly RunFactLinkRecord[];
  readonly nextFactCursor: { readonly createdAtMs: number; readonly linkId: string } | null;
}

export interface RunStopResult {
  readonly outcome: 'UNSUPPORTED_BY_CONNECTOR';
  readonly detail: string;
}

export interface RunSuggestion {
  readonly reason: RunSuggestionReason;
  readonly detailCode: string;
}

export interface NewRunRecord {
  readonly runId: string;
  readonly turnId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly initialContextEligible: boolean;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly conversationCaptureGeneration: number;
  readonly refreshLimit: number;
  readonly contextConfigRevision: number;
  readonly contextTimeoutMs: number;
  readonly contextMaxItems: number;
  readonly contextMaxChars: number;
  readonly policy?: ContextPolicySnapshot | null;
  readonly modelSwitchRevision?: number;
  readonly observability: 'OBSERVABLE' | 'UNOBSERVABLE';
  readonly state: 'OPEN';
}

export interface ContextPolicySnapshot extends ContextSelectionPolicy {
  readonly candidateId: string;
  readonly evaluationId: string;
  readonly validityGeneration: number;
  readonly payloadDigest: string;
  readonly validUntilMs: number;
}

export interface BeginTurnInput {
  readonly turnId: string;
  readonly userId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly conversationCaptureGeneration: number;
  readonly taskText: string;
  readonly currentCwd: string | null;
  readonly signal: AbortSignal;
}

export interface EnsureNativeRunInput {
  readonly turnId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
}

export interface ExplicitContextRequestInput {
  readonly nativeCallerKey?: string | undefined;
  readonly runId: string;
  readonly baseExposureId: string;
  readonly requestId: string;
  readonly queryText: string;
  readonly userId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly conversationCaptureGeneration: number;
  readonly currentCwd: string | null;
  readonly signal: AbortSignal;
}

export interface InitialContextEligibilitySnapshot {
  readonly eligible: boolean;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly conversationCaptureGeneration: number;
}

export interface TurnDelivery {
  readonly record: RunCoordinationRecord;
  readonly delivery: ContextDeliveryResult;
  /** Content from the committed Context pack; never persisted in ar_*. */
  readonly content: string | null;
}

/** A deadline result is canonical exposure history and carries its Run identity. */
export interface TransientContextTimeout {
  readonly transient: true;
  readonly outcome: 'TIMEOUT';
  readonly durationMs: number;
  readonly record: RunCoordinationRecord;
  readonly delivery: ContextDeliveryResult;
}

export interface ContextRunBudgetSnapshot {
  readonly refreshLimit: number;
  readonly contextConfigRevision: number;
  readonly contextTimeoutMs: number;
  readonly contextMaxItems: number;
  readonly contextMaxChars: number;
}
