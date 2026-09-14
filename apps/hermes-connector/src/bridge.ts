import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  type CredentialReader,
  contextHandoffReportId,
  defaultCredentialReader,
  requireConnectorInstallationIdentity,
  runBoundaryEventId,
  withDesktopCoreAvailability,
} from '@sapilume/agent-connector-bridge/core-client';
import { appendAgentConnectorGapMarker } from '@sapilume/agent-connector-bridge/gap-diagnostics';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH,
  agentConnectorAcceptanceIsSuccessful,
  agentConnectorCapabilityFingerprint,
  agentConnectorContextForInjection,
} from '@sapilume/contracts/agent-connector-contract';
import { HERMES_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/hermes-connector-extension-contract';
import { z } from 'zod';

const HERMES_CONNECTOR_IDENTITY = {
  agentType: 'hermes',
  surfaceId: 'tui',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'hermes', surfaceId: 'tui' }),
} as const;
const MAX_IDENTIFIER_BYTES = AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH;
const HERMES_GAP_MARKER_PERSIST_FAILED = 'HERMES_GAP_MARKER_PERSIST_FAILED';
const HERMES_CONTEXT_HANDOFF_REPORT_FAILED = 'HERMES_CONTEXT_HANDOFF_REPORT_FAILED';

const identifier = z
  .string()
  .min(1)
  .max(MAX_IDENTIFIER_BYTES)
  .refine((value) => !value.startsWith('-') && Buffer.byteLength(value, 'utf8') <= MAX_IDENTIFIER_BYTES, 'native identifier is invalid');
const shared = z
  .object({
    data_dir: z
      .string()
      .min(1)
      .max(16 * 1024),
    installation_id_path: z
      .string()
      .min(1)
      .max(16 * 1024),
  })
  .strict();
const requestSchema = z.discriminatedUnion('action', [
  shared.extend({ action: z.literal('session-start'), native_session_id: identifier }),
  shared.extend({
    action: z.literal('session-end'),
    native_session_id: identifier,
    reason: z.string().min(1).max(256),
  }),
  shared.extend({
    action: z.literal('user-turn'),
    native_session_id: identifier,
    native_turn_id: identifier,
    payload: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value, 'utf8') <= AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES, 'payload exceeds the connector byte budget'),
  }),
  shared.extend({
    action: z.literal('assistant-turn'),
    native_session_id: identifier,
    native_turn_id: identifier,
    payload: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value, 'utf8') <= AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES, 'payload exceeds the connector byte budget'),
  }),
  shared.extend({ action: z.literal('gap'), native_session_id: identifier, error_code: z.string().min(1).max(256) }),
]);
type HermesBridgeRequest = z.infer<typeof requestSchema>;

export interface HermesPreparedContextHandoff {
  readonly client: AgentConnectorCoreClient;
  readonly bindingSecret: string;
  readonly connectorInstallationId: string;
  readonly dataDir: string;
  readonly gapWriter: typeof appendAgentConnectorGapMarker;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly runId: string;
  readonly exposureId: string;
}

export interface HermesBridgeEnvironment {
  readonly credentialReader?: CredentialReader | undefined;
  readonly bridgeRequestId: () => string;
  readonly gapWriter?: typeof appendAgentConnectorGapMarker | undefined;
}

function validPaths(request: HermesBridgeRequest): boolean {
  return isAbsolute(request.data_dir) && isAbsolute(request.installation_id_path);
}

function installationId(path: string): string {
  const value = readUtf8RegularFileNoFollow(path, 4 * 1024).content.trim();
  if (!HERMES_INSTALLATION_ID_PATTERN.test(value)) {
    throw new CoreClientError('HERMES_INSTALLATION_IDENTITY_INVALID', 'Hermes installation identity is invalid');
  }
  return value;
}

function recordGap(environment: HermesBridgeEnvironment, dataDir: string, eventKind: string, errorCode: string): boolean {
  try {
    return (environment.gapWriter ?? appendAgentConnectorGapMarker)(dataDir, {
      agentType: HERMES_CONNECTOR_IDENTITY.agentType,
      source: 'hermes-native-plugin-bridge',
      eventKind,
      errorCode,
    });
  } catch {
    return false;
  }
}

function requireGapReceipt(environment: HermesBridgeEnvironment, dataDir: string, eventKind: string, errorCode: string): void {
  if (!recordGap(environment, dataDir, eventKind, errorCode)) {
    throw new CoreClientError(HERMES_GAP_MARKER_PERSIST_FAILED, 'Hermes gap marker could not be persisted');
  }
}

async function withCore<T>(request: HermesBridgeRequest, operation: () => Promise<T>): Promise<T> {
  return withDesktopCoreAvailability({ dataDir: request.data_dir }, operation);
}

async function secret(handshake: { readonly bindingKeychainAccount: string | null }, environment: HermesBridgeEnvironment): Promise<string> {
  if (handshake.bindingKeychainAccount === null) {
    throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret account is missing');
  }
  const value = await (environment.credentialReader ?? defaultCredentialReader())(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount);
  if (value === null) throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret is missing from the secure store');
  return value;
}

async function connectedClient(
  request: HermesBridgeRequest,
  environment: HermesBridgeEnvironment,
): Promise<{
  readonly client: AgentConnectorCoreClient;
  readonly connectorInstallationId: string;
  readonly bindingSecret: string;
} | null> {
  const connectorInstallationId = installationId(request.installation_id_path);
  const client = await AgentConnectorCoreClient.connect({
    dataDir: request.data_dir,
    credentialReader: environment.credentialReader ?? defaultCredentialReader(),
  });
  const handshake = await client.bootstrap({
    ...HERMES_CONNECTOR_IDENTITY,
    connectorInstallationId,
    nativeSessionId: request.native_session_id,
    lifecycleSource: null,
  });
  requireConnectorInstallationIdentity(handshake);
  if (handshake.outcome !== 'CONNECTED') return null;
  return { client, connectorInstallationId, bindingSecret: await secret(handshake, environment) };
}

async function handleSessionStart(request: Extract<HermesBridgeRequest, { action: 'session-start' }>, environment: HermesBridgeEnvironment): Promise<void> {
  await withCore(request, async () => {
    const client = await AgentConnectorCoreClient.connect({
      dataDir: request.data_dir,
      credentialReader: environment.credentialReader ?? defaultCredentialReader(),
    });
    const handshake = await client.bootstrap({
      ...HERMES_CONNECTOR_IDENTITY,
      connectorInstallationId: installationId(request.installation_id_path),
      nativeSessionId: request.native_session_id,
      lifecycleSource: 'STARTUP',
    });
    requireConnectorInstallationIdentity(handshake);
  });
}

async function handleSessionEnd(request: Extract<HermesBridgeRequest, { action: 'session-end' }>, environment: HermesBridgeEnvironment): Promise<void> {
  await withCore(request, async () => {
    const client = await AgentConnectorCoreClient.connect({
      dataDir: request.data_dir,
      credentialReader: environment.credentialReader ?? defaultCredentialReader(),
    });
    await client.sessionEnded({
      ...HERMES_CONNECTOR_IDENTITY,
      connectorInstallationId: installationId(request.installation_id_path),
      nativeSessionId: request.native_session_id,
      reason: request.reason,
    });
  });
}

async function handleUserTurn(
  request: Extract<HermesBridgeRequest, { action: 'user-turn' }>,
  environment: HermesBridgeEnvironment,
): Promise<{ readonly context_text: string | null; readonly handoff: HermesPreparedContextHandoff | null }> {
  return withCore(request, async () => {
    const connected = await connectedClient(request, environment);
    if (connected === null) return { context_text: null, handoff: null };
    const decision = await connected.client.preflight(
      {
        ...HERMES_CONNECTOR_IDENTITY,
        connectorInstallationId: connected.connectorInstallationId,
        nativeSessionId: request.native_session_id,
        nativeTurnId: request.native_turn_id,
        eventKind: 'USER_PROMPT_SUBMITTED',
        cwdHint: null,
      },
      connected.bindingSecret,
    );
    if (decision.captureEligible || decision.contextEligible) {
      await connected.client.observeRunBoundary(
        {
          ...HERMES_CONNECTOR_IDENTITY,
          connectorInstallationId: connected.connectorInstallationId,
          nativeSessionId: request.native_session_id,
          nativeTurnId: request.native_turn_id,
          eventId: runBoundaryEventId('START', request.native_session_id, request.native_turn_id),
          boundary: 'START',
          observedAtMs: Date.now(),
        },
        connected.bindingSecret,
      );
    }
    let contextText: string | null = null;
    let handoff: HermesPreparedContextHandoff | null = null;
    if (decision.contextEligible) {
      try {
        const delivery = await connected.client.deliverContext(
          {
            ...HERMES_CONNECTOR_IDENTITY,
            connectorInstallationId: connected.connectorInstallationId,
            nativeSessionId: request.native_session_id,
            nativeTurnId: request.native_turn_id,
            taskText: request.payload,
            cwdHint: null,
          },
          connected.bindingSecret,
        );
        contextText = agentConnectorContextForInjection(delivery);
        if (contextText !== null && delivery.runId !== null && delivery.exposureId !== null) {
          handoff = {
            ...connected,
            dataDir: request.data_dir,
            gapWriter: environment.gapWriter ?? appendAgentConnectorGapMarker,
            nativeSessionId: request.native_session_id,
            nativeTurnId: request.native_turn_id,
            runId: delivery.runId,
            exposureId: delivery.exposureId,
          };
        }
      } catch (contextError) {
        requireGapReceipt(
          environment,
          request.data_dir,
          'USER_PROMPT_SUBMITTED',
          contextError instanceof CoreClientError ? contextError.code : 'CONTEXT_DELIVERY_FAILED',
        );
      }
    }
    if (decision.captureEligible) {
      try {
        const acceptance = await connected.client.event(
          {
            schemaVersion: 2,
            ...HERMES_CONNECTOR_IDENTITY,
            connectorInstallationId: connected.connectorInstallationId,
            nativeSessionId: request.native_session_id,
            nativeTurnId: request.native_turn_id,
            eventKind: 'USER_PROMPT_SUBMITTED',
            role: 'USER',
            finality: null,
            bridgeRequestId: environment.bridgeRequestId(),
            cursor: null,
            gap: null,
            cwdHint: null,
            payload: request.payload,
            occurredAtMs: null,
            capturedAtMs: Date.now(),
          },
          connected.bindingSecret,
        );
        if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
          requireGapReceipt(environment, request.data_dir, 'USER_PROMPT_SUBMITTED', acceptance.outcome);
        }
      } catch (captureError) {
        requireGapReceipt(
          environment,
          request.data_dir,
          'USER_PROMPT_SUBMITTED',
          captureError instanceof CoreClientError ? captureError.code : 'CAPTURE_DELIVERY_FAILED',
        );
      }
    }
    return { context_text: contextText, handoff };
  });
}

export async function reportHermesContextHandoff(handoff: HermesPreparedContextHandoff, outcome: 'REPORTED' | 'FAILED'): Promise<void> {
  try {
    await handoff.client.reportContextHandoff(
      {
        ...HERMES_CONNECTOR_IDENTITY,
        connectorInstallationId: handoff.connectorInstallationId,
        nativeSessionId: handoff.nativeSessionId,
        nativeTurnId: handoff.nativeTurnId,
        runId: handoff.runId,
        exposureId: handoff.exposureId,
        reportId: contextHandoffReportId(handoff.exposureId, outcome),
        handoff: outcome,
        observedAtMs: Date.now(),
      },
      handoff.bindingSecret,
    );
  } catch (error) {
    if (
      !recordGap({ bridgeRequestId: randomUUID, gapWriter: handoff.gapWriter }, handoff.dataDir, 'CONTEXT_HANDOFF_REPORT', HERMES_CONTEXT_HANDOFF_REPORT_FAILED)
    ) {
      throw new CoreClientError(HERMES_GAP_MARKER_PERSIST_FAILED, 'Hermes gap marker could not be persisted');
    }
    throw error;
  }
}

async function handleAssistantTurn(request: Extract<HermesBridgeRequest, { action: 'assistant-turn' }>, environment: HermesBridgeEnvironment): Promise<void> {
  await withCore(request, async () => {
    const connected = await connectedClient(request, environment);
    if (connected === null) return;
    const decision = await connected.client.preflight(
      {
        ...HERMES_CONNECTOR_IDENTITY,
        connectorInstallationId: connected.connectorInstallationId,
        nativeSessionId: request.native_session_id,
        nativeTurnId: request.native_turn_id,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        cwdHint: null,
      },
      connected.bindingSecret,
    );
    await connected.client.observeRunBoundary(
      {
        ...HERMES_CONNECTOR_IDENTITY,
        connectorInstallationId: connected.connectorInstallationId,
        nativeSessionId: request.native_session_id,
        nativeTurnId: request.native_turn_id,
        eventId: runBoundaryEventId('TERMINAL', request.native_session_id, request.native_turn_id),
        boundary: 'TERMINAL',
        observedAtMs: Date.now(),
      },
      connected.bindingSecret,
    );
    if (!decision.captureEligible) return;
    const acceptance = await connected.client.event(
      {
        schemaVersion: 2,
        ...HERMES_CONNECTOR_IDENTITY,
        connectorInstallationId: connected.connectorInstallationId,
        nativeSessionId: request.native_session_id,
        nativeTurnId: request.native_turn_id,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        role: 'ASSISTANT',
        finality: 'TERMINAL',
        bridgeRequestId: environment.bridgeRequestId(),
        cursor: null,
        gap: null,
        cwdHint: null,
        payload: request.payload,
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      connected.bindingSecret,
    );
    if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
      requireGapReceipt(environment, request.data_dir, 'ASSISTANT_STOP_OBSERVED', acceptance.outcome);
    }
  });
}

export async function executeHermesBridgeRequest(
  raw: unknown,
  environment: HermesBridgeEnvironment = { bridgeRequestId: randomUUID },
): Promise<{ readonly response: Record<string, unknown>; readonly handoff: HermesPreparedContextHandoff | null }> {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success || !validPaths(parsed.data)) return { response: { ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' }, handoff: null };
  const request = parsed.data;
  try {
    if (request.action === 'gap') {
      return {
        response: recordGap(environment, request.data_dir, 'HERMES_PLUGIN', request.error_code)
          ? { ok: true }
          : { ok: false, error_code: HERMES_GAP_MARKER_PERSIST_FAILED },
        handoff: null,
      };
    }
    if (request.action === 'session-start') await handleSessionStart(request, environment);
    else if (request.action === 'session-end') await handleSessionEnd(request, environment);
    else if (request.action === 'user-turn') {
      const result = await handleUserTurn(request, environment);
      return { response: { ok: true, context_text: result.context_text }, handoff: result.handoff };
    } else await handleAssistantTurn(request, environment);
    return { response: { ok: true }, handoff: null };
  } catch (error) {
    const code = error instanceof CoreClientError ? error.code : 'HERMES_BRIDGE_OPERATION_FAILED';
    const gapRecorded = recordGap(environment, request.data_dir, request.action, code);
    return { response: { ok: false, error_code: gapRecorded ? code : HERMES_GAP_MARKER_PERSIST_FAILED }, handoff: null };
  }
}

export async function handleHermesBridgeRequest(
  raw: unknown,
  environment: HermesBridgeEnvironment = { bridgeRequestId: randomUUID },
): Promise<Record<string, unknown>> {
  return (await executeHermesBridgeRequest(raw, environment)).response;
}
