import { AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH } from './agent-connector-limits.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from './agent-connector-version.js';
export { AGENT_CONNECTOR_CONTRACT_VERSION } from './agent-connector-version.js';

/**
 * The first multi-Agent connector wire. It contains only facts every native
 * adapter must be able to prove; adapter-private hook/process details stop at
 * the adapter boundary before this contract is entered.
 */

/** Complete JSON request budget shared by every bridge and the loopback server. */
export const AGENT_CONNECTOR_WIRE_MAX_BYTES = 8 * 1024 * 1024;
/** Reserves envelope fields so an accepted Hook payload always fits the wire budget. */
export const AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES = AGENT_CONNECTOR_WIRE_MAX_BYTES - 64 * 1024;

/** Shared secure-store namespaces; credentials never enter any wire payload. */
export const CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE = 'com.sapilume.connector.bootstrap';
export const AGENT_BINDING_CREDENTIAL_SERVICE = 'com.sapilume.agent-binding';

export { AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH } from './agent-connector-limits.js';

const NonEmptyTextSchema = z.string().min(1).max(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH);
const AgentTypeSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const SurfaceIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

export const AgentConnectorIdentitySchema = z
  .object({
    agentType: AgentTypeSchema,
    surfaceId: SurfaceIdSchema,
    connectorInstallationId: NonEmptyTextSchema,
    /** A deterministic protocol/surface fingerprint, never a secret or path. */
    capabilityFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type AgentConnectorIdentity = z.infer<typeof AgentConnectorIdentitySchema>;

/**
 * A bounded, content-free outage marker written by an adapter bridge while
 * Core is unavailable. It is intentionally separate from the durable event
 * envelope: a bridge must never retain prompt content or native identities
 * merely to report a continuity gap.
 */
export const AgentConnectorGapMarkerSchema = z
  .object({
    markerId: z.string().uuid(),
    atMs: z.number().int().nonnegative(),
    agentType: AgentTypeSchema,
    source: z.string().min(1).max(128),
    eventKind: z.string().min(1).max(128),
    errorCode: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Z0-9_]+$/u),
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
  })
  .strict();
export type AgentConnectorGapMarker = z.infer<typeof AgentConnectorGapMarkerSchema>;

/**
 * Both producer and Core derive the same immutable identity fingerprint. It
 * prevents accidental cross-surface or stale-contract binding without making
 * the catalog a runtime protocol switch.
 */
export function agentConnectorCapabilityFingerprint(input: { readonly agentType: string; readonly surfaceId: string }): string {
  return createHash('sha256')
    .update(`sapilume-agent-connector/${AGENT_CONNECTOR_CONTRACT_VERSION}\n`, 'utf8')
    .update(input.agentType, 'utf8')
    .update('\n', 'utf8')
    .update(input.surfaceId, 'utf8')
    .digest('hex');
}

export const AgentConnectorEventKindSchema = z.enum(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']);
export type AgentConnectorEventKind = z.infer<typeof AgentConnectorEventKindSchema>;

export const AgentConnectorRoleSchema = z.enum(['USER', 'ASSISTANT']);
export type AgentConnectorRole = z.infer<typeof AgentConnectorRoleSchema>;

export const AgentConnectorFinalitySchema = z.enum(['TERMINAL', 'CONTINUATION_REQUESTED', 'UNKNOWN']);
export type AgentConnectorFinality = z.infer<typeof AgentConnectorFinalitySchema>;

const AgentConnectorEventIdentitySchema = AgentConnectorIdentitySchema.extend({
  nativeSessionId: NonEmptyTextSchema,
  nativeTurnId: NonEmptyTextSchema,
}).strict();

/** Content-free first contact; no prompt is examined before this response. */
export const AgentConnectorBootstrapRequestSchema = AgentConnectorIdentitySchema.extend({
  nativeSessionId: NonEmptyTextSchema,
  lifecycleSource: z.enum(['STARTUP', 'RESUME', 'CLEAR', 'COMPACT']).nullable(),
}).strict();
export type AgentConnectorBootstrapRequest = z.infer<typeof AgentConnectorBootstrapRequestSchema>;

export const AgentConnectorBootstrapResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum(['CONNECTED', 'AGENT_DISABLED', 'REBIND_REQUIRED']),
    reasonCode: z.enum(['BINDING_AUTO_REPAIRED', 'BINDING_CONFLICT', 'AGENT_DISABLED']).nullable(),
    bindingKeychainAccount: NonEmptyTextSchema.nullable(),
    sessionGeneration: z.number().int().min(1).nullable(),
    preference: z.enum(['enabled', 'disabled']),
  })
  .strict();
export type AgentConnectorBootstrapResponse = z.infer<typeof AgentConnectorBootstrapResponseSchema>;

export const AgentConnectorSessionEndedRequestSchema = AgentConnectorIdentitySchema.extend({
  nativeSessionId: NonEmptyTextSchema,
  reason: NonEmptyTextSchema,
}).strict();
export type AgentConnectorSessionEndedRequest = z.infer<typeof AgentConnectorSessionEndedRequestSchema>;

export const AgentConnectorSessionEndedResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum(['ENDED', 'NO_OPEN_TURN', 'REBIND_REQUIRED', 'AGENT_DISABLED']),
  })
  .strict();
export type AgentConnectorSessionEndedResponse = z.infer<typeof AgentConnectorSessionEndedResponseSchema>;

export const AgentConnectorPreflightRequestSchema = AgentConnectorIdentitySchema.extend({
  nativeSessionId: NonEmptyTextSchema,
  eventKind: AgentConnectorEventKindSchema,
  /**
   * Some official hook surfaces expose a stable native turn ID only in the
   * transcript written after the content-free authorization check. The event
   * wire itself never permits a null ID.
   */
  nativeTurnId: NonEmptyTextSchema.nullable(),
  cwdHint: NonEmptyTextSchema.nullable(),
}).strict();
export type AgentConnectorPreflightRequest = z.infer<typeof AgentConnectorPreflightRequestSchema>;

export const AgentConnectorPreflightResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum(['ELIGIBLE', 'DATA_USE_DENIED', 'AGENT_DISABLED', 'STALE_AGENT_SESSION']),
    captureEligible: z.boolean(),
    contextEligible: z.boolean(),
    captureGeneration: z.number().int().min(1).nullable(),
    contextGeneration: z.number().int().min(1).nullable(),
    deletionGeneration: z.number().int().nonnegative(),
    userAction: z.object({ zh: NonEmptyTextSchema, en: NonEmptyTextSchema }).strict().nullable(),
  })
  .strict();
export type AgentConnectorPreflightResponse = z.infer<typeof AgentConnectorPreflightResponseSchema>;

/**
 * The shared durable content envelope. `cursor` and `gap` preserve an
 * adapter's continuity claim without manufacturing a timestamp sequence.
 */
/** Exact native message provenance within one user-owned Run. Delegations are agent generated. */
export const AgentConnectorNativeEventSchema = z
  .object({
    messageId: NonEmptyTextSchema,
    sessionId: NonEmptyTextSchema,
    turnId: NonEmptyTextSchema,
    parentSessionId: NonEmptyTextSchema.nullable(),
    parentTurnId: NonEmptyTextSchema.nullable(),
    role: z.enum(['ASSISTANT', 'DELEGATED_INPUT']),
  })
  .strict();
export type AgentConnectorNativeEvent = z.infer<typeof AgentConnectorNativeEventSchema>;
export function agentConnectorNativeEventKey(event: AgentConnectorNativeEvent | null | undefined): string {
  return event == null ? '' : JSON.stringify([event.sessionId, event.turnId, event.messageId]);
}

export function agentConnectorNativeEventMatchesTurn(
  event: AgentConnectorNativeEvent | null | undefined,
  owner: { nativeSessionId: string; nativeTurnId: string; eventKind: string },
): boolean {
  if (event == null) return true;
  const root = event.parentSessionId === null && event.parentTurnId === null;
  return (
    owner.eventKind === 'ASSISTANT_STOP_OBSERVED' &&
    (root
      ? event.sessionId === owner.nativeSessionId && event.turnId === owner.nativeTurnId && event.role === 'ASSISTANT'
      : event.parentSessionId === owner.nativeSessionId && event.parentTurnId === owner.nativeTurnId)
  );
}

export const AgentConnectorEventEnvelopeSchema = AgentConnectorEventIdentitySchema.extend({
  schemaVersion: z.literal(2),
  nativeEvent: AgentConnectorNativeEventSchema.nullable(),
  eventKind: AgentConnectorEventKindSchema,
  role: AgentConnectorRoleSchema,
  finality: AgentConnectorFinalitySchema.nullable(),
  bridgeRequestId: NonEmptyTextSchema,
  cursor: NonEmptyTextSchema.nullable(),
  gap: z.object({ code: NonEmptyTextSchema, afterCursor: NonEmptyTextSchema.nullable() }).strict().nullable(),
  cwdHint: NonEmptyTextSchema.nullable(),
  payload: z
    .string()
    .min(1)
    .refine(
      (payload) => new TextEncoder().encode(payload).byteLength <= AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
      `payload exceeds ${AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES} bytes`,
    ),
  occurredAtMs: z.number().int().nonnegative().nullable(),
  capturedAtMs: z.number().int().nonnegative(),
})
  .strict()
  .superRefine((event, context) => {
    if (!agentConnectorNativeEventMatchesTurn(event.nativeEvent, event)) {
      context.addIssue({ code: 'custom', path: ['nativeEvent'], message: 'native event provenance does not match its owning turn' });
    }
    const expectedRole = event.eventKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'ASSISTANT';
    if (event.role !== expectedRole) {
      context.addIssue({
        code: 'custom',
        path: ['role'],
        message: 'role does not match event kind',
      });
    }
    if ((event.eventKind === 'ASSISTANT_STOP_OBSERVED') !== (event.finality !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['finality'],
        message: 'assistant observations require finality and user prompts cannot carry it',
      });
    }
    if (event.gap !== null && event.cursor !== null) {
      context.addIssue({
        code: 'custom',
        path: ['gap'],
        message: 'a gap report cannot also claim a continuous cursor',
      });
    }
  });
export type AgentConnectorEventEnvelope = z.infer<typeof AgentConnectorEventEnvelopeSchema>;

export const AgentConnectorAcceptanceSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum([
      'ACCEPTED',
      'NO_CHANGE_IDEMPOTENT',
      'SOURCE_EVENT_CONFLICT',
      'DATA_USE_DENIED',
      'AGENT_DISABLED',
      'CAPTURE_BACKPRESSURE',
      'DISCARDED_DELETED_GENERATION',
      'STALE_AGENT_SESSION',
    ]),
    inboxId: NonEmptyTextSchema.nullable(),
    stopCycle: z.number().int().min(1).nullable(),
  })
  .strict();
export type AgentConnectorAcceptance = z.infer<typeof AgentConnectorAcceptanceSchema>;

export function agentConnectorAcceptanceIsSuccessful(outcome: AgentConnectorAcceptance['outcome']): boolean {
  return outcome === 'ACCEPTED' || outcome === 'NO_CHANGE_IDEMPOTENT';
}

export const AgentConnectorContextDeliveryRequestSchema = AgentConnectorEventIdentitySchema.extend({
  taskText: z
    .string()
    .min(1)
    .refine(
      (taskText) => new TextEncoder().encode(taskText).byteLength <= AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
      `task text exceeds ${AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES} bytes`,
    ),
  cwdHint: NonEmptyTextSchema.nullable(),
}).strict();
export type AgentConnectorContextDeliveryRequest = z.infer<typeof AgentConnectorContextDeliveryRequestSchema>;

export const AgentConnectorContextReplayRequestSchema = AgentConnectorIdentitySchema.extend({
  nativeSessionId: NonEmptyTextSchema,
  nativeTurnId: NonEmptyTextSchema,
  runId: NonEmptyTextSchema,
  exposureId: NonEmptyTextSchema,
}).strict();
export type AgentConnectorContextReplayRequest = z.infer<typeof AgentConnectorContextReplayRequestSchema>;

function unicodeScalarLength(value: string): number | null {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return null;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return null;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return null;
    }
    count += 1;
  }
  return count;
}

export const AgentConnectorRunContextRequestSchema = AgentConnectorIdentitySchema.extend({
  nativeBinding: z.object({ nativeSessionId: NonEmptyTextSchema, nativeTurnId: NonEmptyTextSchema }).strict().optional(),
  runId: NonEmptyTextSchema,
  baseExposureId: NonEmptyTextSchema,
  requestId: z.string().uuid(),
  queryText: z.string().superRefine((value, context) => {
    const length = unicodeScalarLength(value);
    if (length === null || length < 1 || length > 4_000) {
      context.addIssue({ code: 'custom', message: 'queryText must contain 1-4000 Unicode scalar values' });
    }
  }),
}).strict();
export type AgentConnectorRunContextRequest = z.infer<typeof AgentConnectorRunContextRequestSchema>;

export const AgentConnectorRunBoundaryRequestSchema = AgentConnectorEventIdentitySchema.extend({
  eventId: NonEmptyTextSchema,
  boundary: z.enum(['START', 'TERMINAL', 'CONTINUATION_REQUESTED', 'UNKNOWN']),
  observedAtMs: z.number().int().nonnegative(),
}).strict();
export type AgentConnectorRunBoundaryRequest = z.infer<typeof AgentConnectorRunBoundaryRequestSchema>;

export const AgentConnectorRunBoundaryResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum(['RECORDED', 'NO_CHANGE_IDEMPOTENT', 'RUN_NOT_FOUND', 'DATA_USE_DENIED', 'AGENT_DISABLED', 'STALE_AGENT_SESSION']),
    runId: NonEmptyTextSchema.nullable(),
    state: z.enum(['OPEN', 'ENDED']).nullable(),
  })
  .strict();
export type AgentConnectorRunBoundaryResponse = z.infer<typeof AgentConnectorRunBoundaryResponseSchema>;

export const AgentConnectorContextHandoffRequestSchema = AgentConnectorEventIdentitySchema.extend({
  runId: NonEmptyTextSchema,
  exposureId: NonEmptyTextSchema,
  reportId: NonEmptyTextSchema,
  handoff: z.enum(['REPORTED', 'FAILED']),
  observedAtMs: z.number().int().nonnegative(),
}).strict();
export type AgentConnectorContextHandoffRequest = z.infer<typeof AgentConnectorContextHandoffRequestSchema>;

export const AgentConnectorContextHandoffResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum([
      'RECORDED',
      'ALREADY_RECORDED',
      'REPORT_CONFLICT',
      'RUN_NOT_FOUND',
      'EXPOSURE_NOT_FOUND',
      'NOT_APPLICABLE',
      'AGENT_DISABLED',
      'STALE_AGENT_SESSION',
    ]),
    handoff: z.enum(['NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED']).nullable(),
  })
  .strict();
export type AgentConnectorContextHandoffResponse = z.infer<typeof AgentConnectorContextHandoffResponseSchema>;

export const AgentConnectorContextDeliveryResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum([
      'PREPARED',
      'EMPTY',
      'TIMEOUT',
      'INDEX_STALE',
      'UNAVAILABLE',
      'REJECTED',
      'AGENT_DISABLED',
      'DISCARDED_DELETED_GENERATION',
      'STALE_AGENT_SESSION',
    ]),
    contextText: z.string().nullable(),
    contextPackIdentity: NonEmptyTextSchema.nullable(),
    runId: NonEmptyTextSchema.nullable(),
    exposureId: NonEmptyTextSchema.nullable(),
    explanationSummary: z
      .object({
        includedCount: z.number().int().nonnegative(),
        excludedCount: z.number().int().nonnegative(),
        truncated: z.boolean(),
        reasonCodes: z.array(NonEmptyTextSchema).max(16),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((response, context) => {
    const hasFrozenPack = response.outcome === 'PREPARED' || response.outcome === 'EMPTY';
    const packFields = [response.contextText, response.contextPackIdentity, response.explanationSummary];
    const carriesAnyPackData = packFields.some((field) => field !== null);
    const carriesCompletePack = packFields.every((field) => field !== null);
    const carriesCompleteAttemptIdentity = response.runId !== null && response.exposureId !== null;
    const carriesPartialAttemptIdentity = (response.runId === null) !== (response.exposureId === null);
    if (
      carriesPartialAttemptIdentity ||
      (hasFrozenPack && (!carriesCompletePack || !carriesCompleteAttemptIdentity)) ||
      (!hasFrozenPack && carriesAnyPackData)
    ) {
      context.addIssue({
        code: 'custom',
        message: hasFrozenPack
          ? 'a Context delivery requires frozen content, Pack identity, Run, Exposure and explanation'
          : 'a non-delivery Context result cannot carry frozen Pack data or a partial attempt identity',
      });
    }
  });
export type AgentConnectorContextDeliveryResponse = z.infer<typeof AgentConnectorContextDeliveryResponseSchema>;

export const AgentConnectorRunContextResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum([
      'PREPARED',
      'EMPTY',
      'TIMEOUT',
      'INDEX_STALE',
      'UNAVAILABLE',
      'REJECTED',
      'AGENT_DISABLED',
      'DISCARDED_DELETED_GENERATION',
      'STALE_AGENT_SESSION',
    ]),
    contextText: z.string().nullable(),
    contextPackIdentity: NonEmptyTextSchema.nullable(),
    runId: NonEmptyTextSchema.nullable(),
    exposureId: NonEmptyTextSchema.nullable(),
    explanationSummary: z
      .object({
        includedCount: z.number().int().nonnegative(),
        excludedCount: z.number().int().nonnegative(),
        truncated: z.boolean(),
        reasonCodes: z.array(NonEmptyTextSchema).max(16),
      })
      .strict()
      .nullable(),
    detailCode: z.string().min(1).max(128).nullable(),
  })
  .strict()
  .superRefine((response, context) => {
    const hasFrozenPack = response.outcome === 'PREPARED' || response.outcome === 'EMPTY';
    const packFields = [response.contextText, response.contextPackIdentity, response.explanationSummary];
    const carriesAnyPackData = packFields.some((field) => field !== null);
    const carriesCompletePack = packFields.every((field) => field !== null);
    const carriesCompleteAttemptIdentity = response.runId !== null && response.exposureId !== null;
    const carriesPartialAttemptIdentity = (response.runId === null) !== (response.exposureId === null);
    const detailMatchesOutcome = hasFrozenPack ? response.detailCode === null : response.detailCode !== null;
    if (
      carriesPartialAttemptIdentity ||
      (hasFrozenPack && (!carriesCompletePack || !carriesCompleteAttemptIdentity)) ||
      (!hasFrozenPack && carriesAnyPackData) ||
      !detailMatchesOutcome
    ) {
      context.addIssue({ code: 'custom', message: 'Context request response fields do not match its outcome' });
    }
  });
export type AgentConnectorRunContextResponse = z.infer<typeof AgentConnectorRunContextResponseSchema>;

/** Frozen EMPTY packs remain replayable, but only PREPARED content belongs in an Agent host prompt. */
export function agentConnectorContextForInjection(response: AgentConnectorContextDeliveryResponse): string | null {
  return response.outcome === 'PREPARED' ? response.contextText : null;
}

export const AgentConnectorStatusResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    agentType: AgentTypeSchema,
    registration: z
      .object({
        agentRegistrationId: NonEmptyTextSchema,
        preference: z.enum(['enabled', 'disabled']),
      })
      .strict()
      .nullable(),
    state: z.enum(['WAITING_FOR_AGENT', 'CONNECTING', 'CONNECTED', 'DETACHED', 'REBIND_REQUIRED', 'INCOMPATIBLE', 'ERROR']).nullable(),
    reasonCode: NonEmptyTextSchema.nullable(),
    binding: z.enum(['active', 'conflict', 'missing']),
    sessionGeneration: z.number().int().min(1).nullable(),
  })
  .strict();
export type AgentConnectorStatusResponse = z.infer<typeof AgentConnectorStatusResponseSchema>;

/** Bootstrap status is content-free but still explicitly scoped to one adapter. */
export const AgentConnectorStatusRequestSchema = z
  .object({
    agentType: AgentTypeSchema,
  })
  .strict();
export type AgentConnectorStatusRequest = z.infer<typeof AgentConnectorStatusRequestSchema>;

/** Native capability tools carry exact references, never executable code or USER text. */
export const CapabilityEvidenceRefSchema = z
  .object({
    sourceId: z.string().min(1).max(128),
    sourceRevisionId: z.string().min(1).max(128),
    evidenceSpanId: z.string().min(1).max(128),
  })
  .strict();
export const CapabilityTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('REQUEST'), requestId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('EXECUTION'), executionId: z.string().uuid() }).strict(),
]);
const CapabilityCallerShape = { ...AgentConnectorIdentitySchema.shape, runId: z.string().min(1).max(128) };
export const AgentConnectorRunCapabilityRequestSchema = z
  .object({
    ...CapabilityCallerShape,
    tool: z.literal('RUN'),
    requestId: z.string().uuid(),
    problem: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('REFERENCE'), problemId: z.string().uuid() }).strict(),
      z.object({ kind: z.literal('FROM_CURRENT_USER_TURN') }).strict(),
    ]),
    inputRefs: z.array(CapabilityEvidenceRefSchema).max(20),
    method: z.union([z.enum(['AUTO', 'BASELINE']), z.string().uuid()]),
  })
  .strict();
export const AgentConnectorCapabilityStatusRequestSchema = z
  .object({
    ...CapabilityCallerShape,
    tool: z.literal('STATUS'),
    target: CapabilityTargetSchema,
  })
  .strict();
export const AgentConnectorCapabilityCancelRequestSchema = z
  .object({
    ...CapabilityCallerShape,
    tool: z.literal('CANCEL'),
    target: CapabilityTargetSchema,
    expectedRevision: z.number().int().positive(),
  })
  .strict();
export const AgentConnectorCapabilityObservationRequestSchema = z
  .object({
    ...CapabilityCallerShape,
    tool: z.literal('OBSERVATION'),
    requestId: z.string().uuid(),
    problemId: z.string().uuid(),
    executionId: z.string().uuid(),
    requestRef: z.string().min(1).max(128),
    expectedExecutionRevision: z.number().int().positive(),
    expectedProblemRevision: z.number().int().positive(),
    evidence: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('USER_EVIDENCE_REF'), sourceRef: CapabilityEvidenceRefSchema }).strict(),
      z.object({ kind: z.literal('TOOL_OBSERVATION_REF'), sourceRef: CapabilityEvidenceRefSchema }).strict(),
      z.object({ kind: z.literal('AGENT_REPORT'), sourceRef: CapabilityEvidenceRefSchema }).strict(),
    ]),
  })
  .strict();
export const AgentConnectorCapabilityRequestSchema = z.discriminatedUnion('tool', [
  AgentConnectorRunCapabilityRequestSchema,
  AgentConnectorCapabilityStatusRequestSchema,
  AgentConnectorCapabilityCancelRequestSchema,
  AgentConnectorCapabilityObservationRequestSchema,
]);
export type AgentConnectorCapabilityRequest = z.infer<typeof AgentConnectorCapabilityRequestSchema>;
export type AgentConnectorRunCapabilityRequest = z.infer<typeof AgentConnectorRunCapabilityRequestSchema>;
export const AgentConnectorCapabilityResponseSchema = z
  .object({
    contractVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum(['WAITING_SOURCE', 'ACCEPTED', 'STATUS', 'CANCELLED', 'OBSERVATION_ACCEPTED', 'INVALIDATED', 'REJECTED', 'UNSUPPORTED']),
    detailCode: z.string().min(1).max(128).nullable(),
    requestId: z.string().uuid().nullable(),
    executionId: z.string().uuid().nullable(),
    problemId: z.string().uuid().nullable(),
    revision: z.number().int().positive().nullable(),
    result: z
      .object({
        state: z.enum(['ACCEPTED', 'RUNNING', 'WAITING_OBSERVATION', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED', 'INTERRUPTED_UNKNOWN']),
        methodVersion: z.string().min(1).max(128),
        outcomeState: z.enum(['SATISFIED', 'UNSATISFIED', 'UNKNOWN']),
        evidenceRefs: z.array(CapabilityEvidenceRefSchema).max(64),
        output: z
          .object({ sourceRef: CapabilityEvidenceRefSchema, role: z.literal('AGENT_GENERATED'), text: z.string().max(1024 * 1024) })
          .strict()
          .nullable(),
        observation: z
          .object({ requestRef: z.string().min(1).max(128), text: z.string().max(16384) })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
    renderedText: z
      .string()
      .max(1024 * 1024 + 128)
      .nullable(),
  })
  .strict();
export type AgentConnectorCapabilityResponse = z.infer<typeof AgentConnectorCapabilityResponseSchema>;
