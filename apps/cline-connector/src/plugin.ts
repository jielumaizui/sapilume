import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  type CredentialReader,
  contextHandoffReportId,
  defaultConnectorDataDir,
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
  type AgentConnectorPreflightResponse,
  agentConnectorAcceptanceIsSuccessful,
  agentConnectorCapabilityFingerprint,
  agentConnectorContextForInjection,
} from '@sapilume/contracts/agent-connector-contract';
import {
  CLINE_INSTALLATION_ID_FILENAME,
  CLINE_INSTALLATION_ID_PATTERN,
  isClineSyntheticUserMetadata,
} from '@sapilume/contracts/cline-connector-extension-contract';

const CLINE_CONNECTOR_IDENTITY = {
  agentType: 'cline',
  surfaceId: 'tui',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'cline', surfaceId: 'tui' }),
} as const;
const MAX_TRACKED_TURNS = 64;
export const CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES = 64 * 1024;
export type ClineSessionShutdownOutcome = 'SESSION_ENDED' | 'GAP_RECORDED';

export interface ClinePluginBridgeEnvironment {
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly credentialReader?: CredentialReader | undefined;
  readonly bridgeRequestId: () => string;
}
export interface ClinePluginFactoryOptions {
  readonly bridgeEnvironment?: Partial<ClinePluginBridgeEnvironment>;
}

interface ClineMessagePart {
  readonly type: string;
  readonly text?: string | undefined;
}
interface ClineMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: readonly ClineMessagePart[];
  readonly createdAt: number;
  readonly metadata?: unknown;
}
interface ClineSnapshot {
  readonly messages: readonly ClineMessage[];
}
interface ClinePluginSetupContext {
  readonly session?: { readonly sessionId?: string | undefined } | undefined;
}
interface ClineBeforeModelInput {
  readonly snapshot: ClineSnapshot;
  readonly request: { readonly messages: readonly ClineMessage[] };
}
interface ClineRunResult {
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly outputText: string;
}
interface ClineAfterRunInput {
  readonly snapshot: ClineSnapshot;
  readonly result: ClineRunResult;
}
interface ClinePluginShape {
  readonly name: string;
  readonly manifest: { readonly capabilities: readonly ['hooks'] };
  setup(_api: unknown, context: ClinePluginSetupContext): void;
  readonly hooks: {
    beforeModel(input: ClineBeforeModelInput): Promise<{ readonly messages: readonly ClineMessage[] } | undefined>;
    afterRun(input: ClineAfterRunInput): Promise<void>;
  };
}
interface PreparedTurn {
  readonly connectorInstallationId: string;
  readonly client: AgentConnectorCoreClient;
  readonly bindingSecret: string;
  readonly decision: AgentConnectorPreflightResponse;
}
interface TrackedTurn {
  readonly prepared: PreparedTurn;
  readonly context: PreparedContextHandoff | null;
}
interface PreparedContextHandoff {
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly runId: string;
  readonly exposureId: string;
  readonly prepared: PreparedTurn;
}

export function defaultClinePluginBridgeEnvironment(environment: NodeJS.ProcessEnv = process.env): ClinePluginBridgeEnvironment {
  return {
    dataDir: environment['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir(),
    installationIdPath: join(defaultClinePluginDir(environment), CLINE_INSTALLATION_ID_FILENAME),
    bridgeRequestId: randomUUID,
  };
}
function errorCode(error: unknown, defaultCode: string): string {
  const code = error instanceof CoreClientError ? error.code : defaultCode;
  return /^[A-Z0-9_]+$/u.test(code) ? code : defaultCode;
}
function gap(environment: ClinePluginBridgeEnvironment, eventKind: string, error: unknown, defaultCode: string): void {
  if (
    !appendAgentConnectorGapMarker(environment.dataDir, {
      agentType: CLINE_CONNECTOR_IDENTITY.agentType,
      source: 'cline-native-plugin',
      eventKind,
      errorCode: errorCode(error, defaultCode),
    })
  )
    process.stderr.write(`sapilume-cline plugin: gap marker could not be persisted (${defaultCode})\n`);
}
function validIdentifier(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && Buffer.byteLength(value, 'utf8') <= AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH;
}
function visibleText(parts: readonly ClineMessagePart[]): string | null {
  const text: string[] = [];
  let bytes = 0;
  for (const part of parts) {
    if (part.type !== 'text' || typeof part.text !== 'string') continue;
    const nextBytes = Buffer.byteLength(part.text, 'utf8') + (text.length === 0 ? 0 : 1);
    if (bytes + nextBytes > AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES) return null;
    text.push(part.text);
    bytes += nextBytes;
  }
  return text.length === 0 ? null : text.join('\n');
}
function currentUser(messages: readonly ClineMessage[]): ClineMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'user' || isClineSyntheticUserMetadata(message.metadata)) continue;
    return validIdentifier(message.id) ? message : null;
  }
  return null;
}
export function readClineInstallationId(path: string): string {
  const value = readUtf8RegularFileNoFollow(path, 4 * 1024).content.trim();
  if (!CLINE_INSTALLATION_ID_PATTERN.test(value))
    throw new CoreClientError('CLINE_INSTALLATION_IDENTITY_INVALID', 'Cline plugin installation identity is invalid');
  return value;
}
async function secret(handshake: { readonly bindingKeychainAccount: string | null }, environment: ClinePluginBridgeEnvironment): Promise<string> {
  if (handshake.bindingKeychainAccount === null) throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret account is missing');
  const value = await (environment.credentialReader ?? defaultCredentialReader())(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount);
  if (value === null) throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret is missing from the secure store');
  return value;
}

class ClinePluginBridge {
  constructor(private readonly environment: ClinePluginBridgeEnvironment) {}
  private async withCore<T>(operation: () => Promise<T>): Promise<T> {
    return withDesktopCoreAvailability({ dataDir: this.environment.dataDir }, operation);
  }
  async prepare(nativeSessionId: string, nativeTurnId: string): Promise<PreparedTurn | null> {
    const connectorInstallationId = readClineInstallationId(this.environment.installationIdPath);
    return this.withCore(async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: this.environment.dataDir,
        credentialReader: this.environment.credentialReader ?? defaultCredentialReader(),
      });
      const handshake = await client.bootstrap({
        ...CLINE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId,
        lifecycleSource: 'STARTUP',
      });
      requireConnectorInstallationIdentity(handshake);
      if (handshake.outcome !== 'CONNECTED') return null;
      const bindingSecret = await secret(handshake, this.environment);
      const decision = await client.preflight(
        {
          ...CLINE_CONNECTOR_IDENTITY,
          connectorInstallationId,
          nativeSessionId,
          nativeTurnId,
          eventKind: 'USER_PROMPT_SUBMITTED',
          cwdHint: null,
        },
        bindingSecret,
      );
      if (decision.captureEligible || decision.contextEligible) {
        await client.observeRunBoundary(
          {
            ...CLINE_CONNECTOR_IDENTITY,
            connectorInstallationId,
            nativeSessionId,
            nativeTurnId,
            eventId: runBoundaryEventId('START', nativeSessionId, nativeTurnId),
            boundary: 'START',
            observedAtMs: Date.now(),
          },
          bindingSecret,
        );
      }
      return { connectorInstallationId, client, bindingSecret, decision };
    });
  }
  async captureUser(prepared: PreparedTurn, nativeSessionId: string, nativeTurnId: string, payload: string): Promise<PreparedContextHandoff | null> {
    let contextText: string | null = null;
    let deliveryIdentity: { readonly runId: string; readonly exposureId: string } | null = null;
    if (prepared.decision.contextEligible) {
      try {
        const delivery = await prepared.client.deliverContext(
          {
            ...CLINE_CONNECTOR_IDENTITY,
            connectorInstallationId: prepared.connectorInstallationId,
            nativeSessionId,
            nativeTurnId,
            taskText: payload,
            cwdHint: null,
          },
          prepared.bindingSecret,
        );
        contextText = agentConnectorContextForInjection(delivery);
        if (contextText !== null && delivery.runId !== null && delivery.exposureId !== null) {
          deliveryIdentity = { runId: delivery.runId, exposureId: delivery.exposureId };
        }
      } catch (contextError) {
        gap(this.environment, 'USER_PROMPT_SUBMITTED', contextError, 'CONTEXT_DELIVERY_FAILED');
      }
    }
    if (prepared.decision.captureEligible) {
      try {
        const acceptance = await prepared.client.event(
          {
            schemaVersion: 2,
            nativeEvent: null,
            ...CLINE_CONNECTOR_IDENTITY,
            connectorInstallationId: prepared.connectorInstallationId,
            nativeSessionId,
            nativeTurnId,
            eventKind: 'USER_PROMPT_SUBMITTED',
            role: 'USER',
            finality: null,
            bridgeRequestId: this.environment.bridgeRequestId(),
            cursor: null,
            gap: null,
            cwdHint: null,
            payload,
            occurredAtMs: null,
            capturedAtMs: Date.now(),
          },
          prepared.bindingSecret,
        );
        if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
          gap(this.environment, 'USER_PROMPT_SUBMITTED', acceptance.outcome, acceptance.outcome);
        }
      } catch (captureError) {
        gap(this.environment, 'USER_PROMPT_SUBMITTED', captureError, 'CAPTURE_DELIVERY_FAILED');
      }
    }
    return contextText === null || deliveryIdentity === null
      ? null
      : {
          nativeSessionId,
          nativeTurnId,
          runId: deliveryIdentity.runId,
          exposureId: deliveryIdentity.exposureId,
          prepared,
        };
  }
  async replayContext(context: PreparedContextHandoff): Promise<string | null> {
    const delivery = await context.prepared.client.replayContext(
      {
        ...CLINE_CONNECTOR_IDENTITY,
        connectorInstallationId: context.prepared.connectorInstallationId,
        nativeSessionId: context.nativeSessionId,
        nativeTurnId: context.nativeTurnId,
        runId: context.runId,
        exposureId: context.exposureId,
      },
      context.prepared.bindingSecret,
    );
    return agentConnectorContextForInjection(delivery);
  }

  async reportContextHandoff(context: PreparedContextHandoff): Promise<void> {
    await context.prepared.client.reportContextHandoff(
      {
        ...CLINE_CONNECTOR_IDENTITY,
        connectorInstallationId: context.prepared.connectorInstallationId,
        nativeSessionId: context.nativeSessionId,
        nativeTurnId: context.nativeTurnId,
        runId: context.runId,
        exposureId: context.exposureId,
        reportId: contextHandoffReportId(context.exposureId, 'REPORTED'),
        handoff: 'REPORTED',
        observedAtMs: Date.now(),
      },
      context.prepared.bindingSecret,
    );
  }
  async finishRun(prepared: PreparedTurn, nativeSessionId: string, nativeTurnId: string, result: ClineRunResult): Promise<void> {
    const decision = await prepared.client.preflight(
      {
        ...CLINE_CONNECTOR_IDENTITY,
        connectorInstallationId: prepared.connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        cwdHint: null,
      },
      prepared.bindingSecret,
    );
    await prepared.client.observeRunBoundary(
      {
        ...CLINE_CONNECTOR_IDENTITY,
        connectorInstallationId: prepared.connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        eventId: runBoundaryEventId(result.status === 'completed' ? 'TERMINAL' : 'UNKNOWN', nativeSessionId, nativeTurnId),
        boundary: result.status === 'completed' ? 'TERMINAL' : 'UNKNOWN',
        observedAtMs: Date.now(),
      },
      prepared.bindingSecret,
    );
    if (result.status !== 'completed') {
      this.recordGap('RUN_ENDED', new Error('Cline run did not complete'), result.status === 'failed' ? 'CLINE_RUN_FAILED' : 'CLINE_RUN_ABORTED');
      return;
    }
    if (!decision.captureEligible) return;
    const payload = result.outputText;
    if (typeof payload !== 'string' || payload.length === 0 || Buffer.byteLength(payload, 'utf8') > AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES) {
      this.recordGap('ASSISTANT_STOP_OBSERVED', new Error('Cline assistant visible text unavailable'), 'CLINE_ASSISTANT_VISIBLE_TEXT_UNAVAILABLE');
      return;
    }
    const acceptance = await prepared.client.event(
      {
        schemaVersion: 2,
        nativeEvent: null,
        ...CLINE_CONNECTOR_IDENTITY,
        connectorInstallationId: prepared.connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        role: 'ASSISTANT',
        finality: 'TERMINAL',
        bridgeRequestId: this.environment.bridgeRequestId(),
        cursor: null,
        gap: null,
        cwdHint: null,
        payload,
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      prepared.bindingSecret,
    );
    if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
      gap(this.environment, 'ASSISTANT_STOP_OBSERVED', acceptance.outcome, acceptance.outcome);
    }
  }
  recordGap(eventKind: string, error: unknown, defaultCode: string): void {
    gap(this.environment, eventKind, error, defaultCode);
  }
}

/**
 * Cline's public AgentRuntime plugin. The map is bounded, process-local turn
 * coordination only: Cline retains its own transcript and Core remains the
 * sole owner for session, permission, Context, and captured content.
 */
export function createSapilumeClinePlugin(options: ClinePluginFactoryOptions = {}): ClinePluginShape {
  const environment = { ...defaultClinePluginBridgeEnvironment(), ...options.bridgeEnvironment };
  const bridge = new ClinePluginBridge(environment);
  let nativeSessionId: string | null = null;
  const turns = new Map<string, TrackedTurn>();
  let serial = Promise.resolve();
  const enqueue = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = serial;
    let release!: () => void;
    serial = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
  const beforeModel = async ({ snapshot, request }: ClineBeforeModelInput): Promise<{ readonly messages: readonly ClineMessage[] } | undefined> =>
    enqueue(async () => {
      if (nativeSessionId === null || !validIdentifier(nativeSessionId)) {
        bridge.recordGap('USER_PROMPT_SUBMITTED', new Error('Cline setup did not provide a session id'), 'CLINE_SESSION_ID_UNAVAILABLE');
        return undefined;
      }
      const user = currentUser(snapshot.messages);
      if (user === null) {
        bridge.recordGap('USER_PROMPT_SUBMITTED', new Error('Cline model request has no native user message'), 'CLINE_USER_TURN_UNAVAILABLE');
        return undefined;
      }
      let tracked = turns.get(user.id);
      if (tracked === undefined) {
        if (turns.size >= MAX_TRACKED_TURNS) {
          bridge.recordGap('USER_PROMPT_SUBMITTED', new Error('Cline pending turn capacity reached'), 'CLINE_PENDING_TURN_CAPACITY_REACHED');
          return undefined;
        }
        try {
          const prepared = await bridge.prepare(nativeSessionId, user.id);
          if (prepared === null || (!prepared.decision.captureEligible && !prepared.decision.contextEligible)) return undefined;
          // The user payload is accessed only after Core's preflight makes this
          // particular turn eligible; a denied turn never becomes bridge input.
          const payload = visibleText(user.content);
          if (payload === null) {
            bridge.recordGap('USER_PROMPT_SUBMITTED', new Error('Cline user visible text unavailable'), 'CLINE_USER_VISIBLE_TEXT_UNAVAILABLE');
            return undefined;
          }
          tracked = {
            prepared,
            context: await bridge.captureUser(prepared, nativeSessionId, user.id, payload),
          };
          turns.set(user.id, tracked);
        } catch (error) {
          bridge.recordGap('USER_PROMPT_SUBMITTED', error, 'CLINE_USER_CAPTURE_FAILED');
          return undefined;
        }
      }
      if (tracked.context === null) return undefined;
      // Each provider request must re-read this exact exposure through Core.
      let contextText: string | null;
      try {
        contextText = await bridge.replayContext(tracked.context);
      } catch (error) {
        bridge.recordGap('USER_PROMPT_SUBMITTED', error, 'CLINE_CONTEXT_REPLAY_FAILED');
        return undefined;
      }
      if (contextText === null) return undefined;
      const output: { readonly messages: readonly ClineMessage[] } = {
        messages: [
          {
            id: `sapilume-context-${user.id}`,
            role: 'user',
            content: [{ type: 'text', text: contextText }],
            createdAt: Date.now(),
          },
          ...request.messages,
        ],
      };
      try {
        await bridge.reportContextHandoff(tracked.context);
      } catch (error) {
        bridge.recordGap('CONTEXT_HANDOFF', error, 'CLINE_CONTEXT_HANDOFF_REPORT_FAILED');
      }
      return output;
    });
  const afterRun = async ({ snapshot, result }: ClineAfterRunInput): Promise<void> =>
    enqueue(async () => {
      if (nativeSessionId === null) return;
      if (!['completed', 'failed', 'aborted'].includes(result.status)) {
        bridge.recordGap('RUN_ENDED', new Error('Unknown Cline run status'), 'CLINE_RUN_STATUS_INVALID');
        return;
      }
      const user = currentUser(snapshot.messages);
      if (user === null) {
        bridge.recordGap('ASSISTANT_STOP_OBSERVED', new Error('Cline terminal model result has no native user turn'), 'CLINE_ASSISTANT_TURN_UNAVAILABLE');
        return;
      }
      const tracked = turns.get(user.id);
      if (tracked === undefined) return;
      turns.delete(user.id);
      try {
        await bridge.finishRun(tracked.prepared, nativeSessionId, user.id, result);
      } catch (error) {
        bridge.recordGap('ASSISTANT_STOP_OBSERVED', error, 'CLINE_ASSISTANT_CAPTURE_FAILED');
      }
    });
  return {
    name: 'sapilume-cline',
    manifest: { capabilities: ['hooks'] },
    setup(_api, context): void {
      const sessionId = context.session?.sessionId;
      nativeSessionId = typeof sessionId === 'string' && validIdentifier(sessionId) ? sessionId : null;
    },
    hooks: { beforeModel, afterRun },
  };
}

/** The companion public SessionShutdown hook imports this to close the same Core-native session. */
export async function handleClineSessionShutdown(input: unknown, environment: ClinePluginBridgeEnvironment): Promise<ClineSessionShutdownOutcome> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    gap(environment, 'SESSION_ENDED', new Error('Cline SessionShutdown payload is not an object'), 'CLINE_SESSION_SHUTDOWN_INVALID');
    return 'GAP_RECORDED';
  }
  const record = input as { sessionContext?: { rootSessionId?: unknown }; taskId?: unknown; reason?: unknown };
  const sessionId = record.sessionContext?.rootSessionId;
  const nativeSessionId = typeof sessionId === 'string' && validIdentifier(sessionId) ? sessionId : null;
  if (nativeSessionId === null) {
    gap(environment, 'SESSION_ENDED', new Error('Cline SessionShutdown payload has no root session id'), 'CLINE_SESSION_SHUTDOWN_INVALID');
    return 'GAP_RECORDED';
  }
  const reason = typeof record.reason === 'string' && record.reason.length > 0 ? record.reason.slice(0, 256) : 'cline_session_shutdown';
  try {
    const connectorInstallationId = readClineInstallationId(environment.installationIdPath);
    await withDesktopCoreAvailability({ dataDir: environment.dataDir }, async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader ?? defaultCredentialReader(),
      });
      await client.sessionEnded({ ...CLINE_CONNECTOR_IDENTITY, connectorInstallationId, nativeSessionId, reason });
    });
    return 'SESSION_ENDED';
  } catch (error) {
    gap(environment, 'SESSION_ENDED', error, 'CLINE_SESSION_END_FAILED');
    return 'GAP_RECORDED';
  }
}

/** Parses a documented hook payload only after applying the same bounded-input rule as the generated hook. */
export async function handleClineSessionShutdownPayload(raw: string, environment: ClinePluginBridgeEnvironment): Promise<ClineSessionShutdownOutcome> {
  if (Buffer.byteLength(raw, 'utf8') > CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES) {
    gap(environment, 'SESSION_ENDED', new Error('Cline SessionShutdown payload exceeds the bridge limit'), 'CLINE_SESSION_SHUTDOWN_PAYLOAD_TOO_LARGE');
    return 'GAP_RECORDED';
  }
  try {
    return await handleClineSessionShutdown(JSON.parse(raw) as unknown, environment);
  } catch (error) {
    gap(environment, 'SESSION_ENDED', error, 'CLINE_SESSION_SHUTDOWN_INVALID');
    return 'GAP_RECORDED';
  }
}

export default createSapilumeClinePlugin();
