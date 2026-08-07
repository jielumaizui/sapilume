import { z } from 'zod';

/**
 * Cross-process wire contracts between the stateless Codex bridges and the
 * Sapilume core. This package owns wire vocabulary only; domain objects stay
 * with their owning modules, and browser-facing UI contracts stay in core's
 * browser-safe subpath exports.
 */

export const CONNECTOR_CONTRACT_VERSION = 11;

/**
 * Keychain service name of the InstallationBootstrapCredential, shared by the
 * core (writer) and the Codex bridges (reader). It gates only the
 * content-free bootstrap/status routes.
 */
export const CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE = 'com.sapilume.connector.bootstrap';

/**
 * AgentConnectionState vocabulary (v2.2), shared by the browser read model
 * and the connector status wire. Core's agent-connection-contract re-exports
 * these schemas so every consumer parses against one definition.
 */
export const AgentConnectionStateSchema = z.enum([
  'WAITING_FOR_AGENT',
  'CONNECTING',
  'CONNECTED',
  'DETACHED',
  'REBIND_REQUIRED',
  'INCOMPATIBLE',
  'ERROR',
]);
export type AgentConnectionState = z.infer<typeof AgentConnectionStateSchema>;

export const AgentConnectionReasonCodeSchema = z.enum([
  'CODEX_NOT_FOUND',
  'CODEX_PROBE_FAILED',
  'CODEX_VERSION_UNSUPPORTED',
  'CODEX_SURFACE_UNSUPPORTED',
  'CODEX_PLUGIN_NOT_INSTALLED',
  'CODEX_PLUGIN_DAMAGED',
  'CODEX_PLUGIN_DISABLED',
  'CODEX_PLUGIN_VERSION_MISMATCH',
  'CODEX_HOOK_TRUST_REQUIRED',
  'BINDING_AUTO_REPAIRED',
  'BINDING_CONFLICT',
]);
export type AgentConnectionReasonCode = z.infer<typeof AgentConnectionReasonCodeSchema>;

export const AgentObservedStateSchema = z
  .object({
    state: AgentConnectionStateSchema,
    /** Null when the agent is connected with nothing to report. */
    reasonCode: AgentConnectionReasonCodeSchema.nullable(),
    cliVersion: z.string().min(1).nullable(),
    desktopVersion: z.string().min(1).nullable(),
    ideExtensionDetected: z.boolean(),
    pluginInstalled: z.boolean(),
    pluginVersion: z.string().min(1).nullable(),
    mcpServerConfigured: z.boolean(),
  })
  .strict();
export type AgentObservedState = z.infer<typeof AgentObservedStateSchema>;

/**
 * The `/internal/v1/bootstrap/status` payload and the `connector_status` MCP
 * tool result. Non-sensitive by contract: no secrets, paths, prompts, content
 * hashes or diagnostic payloads.
 */
export const ConnectorStatusResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    agentType: z.literal('codex'),
    registration: z
      .object({
        agentRegistrationId: z.string().min(1),
        preference: z.enum(['enabled', 'disabled']),
      })
      .strict()
      .nullable(),
    observed: AgentObservedStateSchema.nullable(),
    plugin: z
      .object({
        marketplaceRegistered: z.boolean(),
        installed: z.boolean(),
        enabled: z.boolean(),
        installedVersion: z.string().min(1).nullable(),
        mcpServerConfigured: z.boolean(),
      })
      .strict()
      .nullable(),
    /** Non-sensitive binding state; the secret never crosses this wire. */
    binding: z.enum(['active', 'conflict', 'missing']),
    /** Current open AgentSession generation, if any. */
    sessionGeneration: z.number().int().min(1).nullable(),
  })
  .strict();
export type ConnectorStatusResponse = z.infer<typeof ConnectorStatusResponseSchema>;

/** Error envelope shared by internal connector routes. */
export const ConnectorInternalErrorSchema = z
  .object({ error: z.object({ code: z.string().min(1) }).strict() })
  .strict();

/**
 * Keychain service name for LocalAgentBinding secrets, shared by the core
 * (writer) and the Codex bridges (reader). The database only stores the
 * secret's SHA-256 fingerprint.
 */
export const AGENT_BINDING_CREDENTIAL_SERVICE = 'com.sapilume.agent-binding';

/**
 * POST /internal/v1/bootstrap/handshake — content-free: it carries only
 * installation identity and lifecycle facts, never prompts or content.
 * v9: scoped DataUse eligibility is decided per preflight/exchange by the
 * core; the handshake no longer projects a global `dataUses` copy.
 */
export const BootstrapHandshakeRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    /** Lifecycle source for SessionStart-driven handshakes; null for reconciles driven by other events. */
    sessionStartSource: z.enum(['startup', 'resume', 'clear', 'compact']).nullable(),
  })
  .strict();
export type BootstrapHandshakeRequest = z.infer<typeof BootstrapHandshakeRequestSchema>;

export const BootstrapHandshakeOutcomeSchema = z.enum([
  'CONNECTED',
  'AGENT_DISABLED',
  'REBIND_REQUIRED',
]);

export const BootstrapHandshakeResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    outcome: BootstrapHandshakeOutcomeSchema,
    reasonCode: z
      .enum(['BINDING_AUTO_REPAIRED', 'BINDING_CONFLICT', 'AGENT_DISABLED'])
      .nullable(),
    /** Keychain account the bridge reads the binding secret from. */
    bindingKeychainAccount: z.string().min(1).nullable(),
    sessionGeneration: z.number().int().min(1).nullable(),
    preference: z.enum(['enabled', 'disabled']),
  })
  .strict();
export type BootstrapHandshakeResponse = z.infer<typeof BootstrapHandshakeResponseSchema>;

/** POST /internal/v1/exchange/handshake — reconcile for established bindings. */
export const ExchangeHandshakeRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
  })
  .strict();
export type ExchangeHandshakeRequest = z.infer<typeof ExchangeHandshakeRequestSchema>;

export const ExchangeHandshakeResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    preference: z.enum(['enabled', 'disabled']),
    sessionGeneration: z.number().int().min(1),
  })
  .strict();
export type ExchangeHandshakeResponse = z.infer<typeof ExchangeHandshakeResponseSchema>;

/** Content-free lifecycle notification for a native Codex session. */
export const SessionEndedRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    reason: z.string().min(1),
  })
  .strict();
export type SessionEndedRequest = z.infer<typeof SessionEndedRequestSchema>;

export const SessionEndedResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum(['ENDED', 'NO_OPEN_TURN', 'REBIND_REQUIRED', 'AGENT_DISABLED']),
  })
  .strict();
export type SessionEndedResponse = z.infer<typeof SessionEndedResponseSchema>;

/** Canonical wire representation of macOS `ps lstart` output. */
export function canonicalProcessStartMarker(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * A process identity is PID + immutable start marker, never PID alone. The
 * marker prevents a reused PID from being mistaken for the Codex host that
 * emitted the Stop observation. No command line or user content crosses the
 * wire.
 */
export const HostProcessIdentitySchema = z
  .object({
    // Darwin's pid_max is 99,999; bounding here also prevents one malformed
    // bootstrap request from invalidating the whole batched `ps -p` probe.
    pid: z.number().int().min(2).max(99_999),
    startedAt: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => value === canonicalProcessStartMarker(value), {
        message: 'process start marker must use canonical whitespace',
      }),
  })
  .strict();
export type HostProcessIdentity = z.infer<typeof HostProcessIdentitySchema>;

/**
 * POST /internal/v1/bootstrap/session-end-watch — registers positive
 * process-exit evidence from a non-terminal Hook observation. Stop itself is
 * not a terminal signal: another hook may request continuation and produce
 * another Stop.
 */
export const SessionEndWatchRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    hostProcess: HostProcessIdentitySchema,
  })
  .strict();
export type SessionEndWatchRequest = z.infer<typeof SessionEndWatchRequestSchema>;

export const SessionEndWatchResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    outcome: z.enum([
      'WATCHING',
      'ALREADY_WATCHING',
      'WATCH_REPLACED',
      'ENDED',
      'NO_ACTIVE_SESSION',
    ]),
  })
  .strict();
export type SessionEndWatchResponse = z.infer<typeof SessionEndWatchResponseSchema>;

/** Connector event kinds exchanged between bridge and core (F0-06+). */
export const ConnectorEventKindSchema = z.enum([
  'SESSION_STARTED',
  'SESSION_RESUMED',
  'SESSION_COMPACTED',
  'SESSION_ENDED',
  'USER_PROMPT_SUBMITTED',
  'ASSISTANT_STOP_OBSERVED',
]);
export type ConnectorEventKind = z.infer<typeof ConnectorEventKindSchema>;

/**
 * POST /internal/v1/exchange/preflight — the default-deny boundary. It is
 * content-free by construction: the bridge asks with identity and project
 * hints only, before any prompt/content is extracted, normalized, hashed or
 * persisted. A denied answer leaves no trace of the turn.
 */
export const ExchangePreflightRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    eventKind: ConnectorEventKindSchema,
    /** Required for content events; lifecycle events omit it. */
    nativeTurnId: z.string().min(1).nullable(),
    projectHint: z.object({ cwd: z.string().min(1) }).strict().nullable(),
  })
  .strict();
export type ExchangePreflightRequest = z.infer<typeof ExchangePreflightRequestSchema>;

export const ExchangePreflightOutcomeSchema = z.enum([
  'ELIGIBLE',
  'DATA_USE_DENIED',
  'PROJECT_AMBIGUOUS',
  'PROJECT_UNBOUND',
  'AGENT_DISABLED',
  'STALE_AGENT_SESSION',
  'CODEX_NATIVE_TURN_ID_MISSING',
]);

export const ExchangePreflightResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    outcome: ExchangePreflightOutcomeSchema,
    projectResolution: z.enum(['EXACT', 'AUTHORIZED_DEFAULT', 'AMBIGUOUS', 'UNBOUND']).nullable(),
    projectId: z.string().min(1).nullable(),
    captureEligible: z.boolean(),
    contextEligible: z.boolean(),
    captureGeneration: z.number().int().min(1).nullable(),
    contextGeneration: z.number().int().min(1).nullable(),
    /**
     * A bilingual user action from the core's reason registry, present only
     * when the outcome needs one (e.g. an unbound Project). The bridge may
     * surface it through the Hook's systemMessage channel.
     */
    userAction: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict().nullable(),
  })
  .strict();
export type ExchangePreflightResponse = z.infer<typeof ExchangePreflightResponseSchema>;

/**
 * POST /internal/v1/exchange/events — the durable acceptance of one content
 * event. Only ever sent after a preflight said the use is eligible; the core
 * re-checks everything at acceptance time.
 */
export const ConnectorEventEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(1),
    connectorType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    eventKind: z.enum(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']),
    /** One per bridge process; internal retries reuse it (stop-cycle dedupe). */
    bridgeRequestId: z.string().min(1),
    projectHint: z.object({ cwd: z.string().min(1) }).strict().nullable(),
    stopHookActive: z.boolean().nullable(),
    payload: z.string().min(1),
    occurredAtMs: z.number().int().nonnegative().nullable(),
    capturedAtMs: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((event, context) => {
    const validStopState =
      event.eventKind === 'ASSISTANT_STOP_OBSERVED'
        ? typeof event.stopHookActive === 'boolean'
        : event.stopHookActive === null;
    if (!validStopState) {
      context.addIssue({
        code: 'custom',
        path: ['stopHookActive'],
        message:
          event.eventKind === 'ASSISTANT_STOP_OBSERVED'
            ? 'Stop observations require stopHookActive'
            : 'user fragments cannot carry Stop state',
      });
    }
  });
export type ConnectorEventEnvelope = z.infer<typeof ConnectorEventEnvelopeSchema>;

export const ConnectorAcceptanceOutcomeSchema = z.enum([
  'ACCEPTED',
  'NO_CHANGE_IDEMPOTENT',
  'SOURCE_EVENT_CONFLICT',
  'DATA_USE_DENIED',
  'PROJECT_AMBIGUOUS',
  'PROJECT_UNBOUND',
  'AGENT_DISABLED',
  'CAPTURE_BACKPRESSURE',
  'DISCARDED_DELETED_GENERATION',
  'STALE_AGENT_SESSION',
  'CODEX_NATIVE_TURN_ID_MISSING',
]);

export const ConnectorAcceptanceSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    outcome: ConnectorAcceptanceOutcomeSchema,
    inboxId: z.string().min(1).nullable(),
    stopCycle: z.number().int().min(1).nullable(),
  })
  .strict();
export type ConnectorAcceptance = z.infer<typeof ConnectorAcceptanceSchema>;

/** POST /internal/v1/exchange/context — bounded frozen Context seam. */
export const ContextDeliveryRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
    nativeTurnId: z.string().min(1),
    taskText: z.string().min(1),
    projectHint: z.object({ cwd: z.string().min(1) }).strict().nullable(),
  })
  .strict();
export type ContextDeliveryRequest = z.infer<typeof ContextDeliveryRequestSchema>;

export const ContextDeliveryOutcomeSchema = z.enum([
  'DELIVERED',
  'TRUNCATED',
  'DELIVERED_EMPTY',
  'NOT_ELIGIBLE',
  'TIMEOUT',
  'DENIED',
  'LIMIT_EXCEEDED',
  'AGENT_DISABLED',
  'PROJECT_AMBIGUOUS',
  'PROJECT_UNBOUND',
  'DISCARDED_DELETED_GENERATION',
  'STALE_AGENT_SESSION',
]);

export const ContextDeliveryResponseSchema = z
  .object({
    contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
    outcome: ContextDeliveryOutcomeSchema,
    /** Rendered only by the Context owner; the bridge injects it unchanged. */
    contextText: z.string().nullable(),
    contextPackIdentity: z.string().min(1).nullable(),
    runId: z.string().min(1).nullable(),
    /** v11's bounded wire explanation; detailed decisions stay in Core. */
    explanationSummary: z
      .object({
        includedCount: z.number().int().nonnegative(),
        excludedCount: z.number().int().nonnegative(),
        truncated: z.boolean(),
        reasonCodes: z.array(z.string().min(1)).max(16),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((response, context) => {
    const carriesFrozenPack =
      response.outcome === 'DELIVERED' ||
      response.outcome === 'TRUNCATED' ||
      response.outcome === 'DELIVERED_EMPTY';
    const carriesCompletePack =
      response.contextText !== null &&
      response.contextPackIdentity !== null &&
      response.runId !== null &&
      response.explanationSummary !== null;
    if (carriesFrozenPack !== carriesCompletePack) {
      context.addIssue({
        code: 'custom',
        message: carriesFrozenPack
          ? 'a Context delivery requires frozen content, identity, run and explanation'
          : 'a non-delivery Context result cannot carry frozen Context data',
      });
    }
  });
export type ContextDeliveryResponse = z.infer<typeof ContextDeliveryResponseSchema>;

/**
 * The explicit cognition command surface (v11): a content route guarded only
 * by the Binding credential. Evidence commands use an explicit EvidenceRef or
 * unique quote; direct commands address a current cognition id. The Core,
 * never the connector, resolves the cwd Project hint and captures the head
 * used for the direct command's CAS.
 */
export const ConnectorCognitionOperationSchema = z.enum([
  'REMEMBER',
  'DISTILL',
  'CORRECT',
  'FORGET',
  'CHANGE_SCOPE',
]);
export type ConnectorCognitionOperation = z.infer<typeof ConnectorCognitionOperationSchema>;

export const ConnectorCognitionScopeSchema = z.enum(['PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL']);
export type ConnectorCognitionScope = z.infer<typeof ConnectorCognitionScopeSchema>;

export const ConnectorCognitionCommandRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    operation: ConnectorCognitionOperationSchema,
    commandText: z.string().min(1).max(2000),
    /** Explicit EvidenceSpan references (highest target priority). */
    evidenceRefs: z.array(z.string().min(1)).min(1).max(16).nullable(),
    /** A unique exact quote of the target content. */
    exactQuote: z.string().min(1).max(2000).nullable(),
    /** Direct command target; evidence commands leave this null. */
    cognitionId: z.string().min(1).nullable().default(null),
    /** CHANGE_SCOPE's requested durable scope; otherwise null. */
    requestedScope: ConnectorCognitionScopeSchema.nullable().default(null),
    /** Only PROJECT_AGENT carries this named Agent registration. */
    scopeAgentRegistrationId: z.string().min(1).nullable().default(null),
    projectHint: z.object({ cwd: z.string().min(1) }).strict().nullable(),
    /** The caller's idempotency key: a replay returns the same operation. */
    idempotencyKey: z.string().min(1).max(200),
    /** Transport trace only; never part of the proposal identity. */
    bridgeRequestId: z.string().min(1),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.evidenceRefs !== null && request.exactQuote !== null) {
      context.addIssue({
        code: 'custom',
        path: ['exactQuote'],
        message: 'a command carries at most one target hint',
      });
    }
    const direct =
      request.operation === 'CORRECT' ||
      request.operation === 'FORGET' ||
      request.operation === 'CHANGE_SCOPE';
    if (direct && request.cognitionId === null) {
      context.addIssue({
        code: 'custom',
        path: ['cognitionId'],
        message: 'a direct cognition command requires a cognition id',
      });
    }
    if (direct && (request.evidenceRefs !== null || request.exactQuote !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['evidenceRefs'],
        message: 'a direct cognition command cannot carry an evidence target',
      });
    }
    if (!direct && request.cognitionId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['cognitionId'],
        message: 'an evidence command cannot target a cognition id',
      });
    }
    if (request.operation === 'CHANGE_SCOPE' && request.requestedScope === null) {
      context.addIssue({
        code: 'custom',
        path: ['requestedScope'],
        message: 'a scope change requires the requested effective scope',
      });
    }
    if (request.operation !== 'CHANGE_SCOPE' && request.requestedScope !== null) {
      context.addIssue({
        code: 'custom',
        path: ['requestedScope'],
        message: 'only a scope change carries an effective scope',
      });
    }
    if (request.operation !== 'CHANGE_SCOPE' && request.scopeAgentRegistrationId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['scopeAgentRegistrationId'],
        message: 'only a scope change carries an agent registration',
      });
    }
    if (request.requestedScope === 'PROJECT_AGENT' && request.scopeAgentRegistrationId === null) {
      context.addIssue({
        code: 'custom',
        path: ['scopeAgentRegistrationId'],
        message: 'a project-agent scope requires an agent registration',
      });
    }
    if (
      request.requestedScope !== null &&
      request.requestedScope !== 'PROJECT_AGENT' &&
      request.scopeAgentRegistrationId !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['scopeAgentRegistrationId'],
        message: 'only a project-agent scope carries an agent registration',
      });
    }
  });
export type ConnectorCognitionCommandRequest = z.infer<
  typeof ConnectorCognitionCommandRequestSchema
>;

/** The fixed final ExplicitCommandResult set (none of these is a success). */
export const ConnectorCognitionFinalResultSchema = z.enum([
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
export type ConnectorCognitionFinalResult = z.infer<
  typeof ConnectorCognitionFinalResultSchema
>;

const CognitionResultFieldsSchema = z
  .object({
    operationId: z.string().min(1).nullable(),
    commandId: z.string().min(1).nullable(),
    finalResult: ConnectorCognitionFinalResultSchema.nullable(),
    cognitionId: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    /** Bilingual next action for the non-success finals. */
    userAction: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict().nullable(),
  })
  .strict();

export const ConnectorCognitionCommandResponseSchema = CognitionResultFieldsSchema.extend({
  contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
  outcome: z.enum(['FINAL', 'PROCESSING', 'AGENT_DISABLED']),
}).strict();
export type ConnectorCognitionCommandResponse = z.infer<
  typeof ConnectorCognitionCommandResponseSchema
>;

/** POST /internal/v1/cognition/status — the bounded status of one operation. */
export const ConnectorCognitionCommandStatusRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    operationId: z.string().min(1),
  })
  .strict();
export type ConnectorCognitionCommandStatusRequest = z.infer<
  typeof ConnectorCognitionCommandStatusRequestSchema
>;

export const ConnectorCognitionCommandStatusResponseSchema = CognitionResultFieldsSchema.extend({
  contractVersion: z.literal(CONNECTOR_CONTRACT_VERSION),
  outcome: z.enum(['FINAL', 'PROCESSING', 'OPERATION_UNKNOWN', 'AGENT_DISABLED']),
}).strict();
export type ConnectorCognitionCommandStatusResponse = z.infer<
  typeof ConnectorCognitionCommandStatusResponseSchema
>;

/** Compact may only replay the one frozen pack of the current open turn. */
export const ContextReplayRequestSchema = z
  .object({
    agentType: z.literal('codex'),
    codexInstallationId: z.string().min(1),
    nativeSessionId: z.string().min(1),
  })
  .strict();
export type ContextReplayRequest = z.infer<typeof ContextReplayRequestSchema>;
