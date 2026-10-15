import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  type CredentialReader,
  defaultConnectorDataDir,
  defaultCredentialReader,
  contextHandoffReportId,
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
import { OPENCODE_INSTALLATION_ID_FILENAME, OPENCODE_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/opencode-connector-extension-contract';

const OPENCODE_CONNECTOR_IDENTITY = {
  agentType: 'opencode',
  surfaceId: 'tui',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'opencode', surfaceId: 'tui' }),
} as const;

const OPENCODE_CONTEXT_TOAST = {
  title: 'Sapilume',
  message: 'Sapilume Context 已添加到本轮对话。',
  variant: 'info' as const,
  duration: 5_000,
};

const MAX_TRACKED_NATIVE_SESSIONS = 128;
const MAX_VISIBLE_MESSAGE_PARTS = 4_096;
const OPENCODE_HOST_CALL_TIMEOUT_MS = 5_000;

export interface OpenCodePluginBridgeEnvironment {
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly coreServiceDefinitionPath?: string | undefined;
  readonly credentialReader?: CredentialReader | undefined;
  readonly bridgeRequestId: () => string;
}

export interface OpenCodePluginFactoryOptions {
  readonly bridgeEnvironment?: Partial<OpenCodePluginBridgeEnvironment> | undefined;
}

interface OpenCodeTextPart {
  readonly type: string;
  readonly text?: string | undefined;
}

interface OpenCodeUserMessage {
  readonly id: string;
  readonly sessionID: string;
  readonly role: 'user';
  readonly time: { readonly created: number };
}

interface OpenCodeAssistantMessage {
  readonly id: string;
  readonly sessionID: string;
  /** OpenCode's public linkage to the user message that started this turn. */
  readonly parentID: string;
  readonly role: 'assistant';
  readonly time: { readonly created: number; readonly completed: number };
}

interface OpenCodePluginClient {
  readonly session: {
    message(input: { readonly path: { readonly id: string; readonly messageID: string }; readonly signal: AbortSignal }): Promise<{
      readonly data?: { readonly info: OpenCodeAssistantMessage; readonly parts: readonly OpenCodeTextPart[] } | undefined;
    }>;
  };
  readonly tui: {
    showToast(input: { readonly body: typeof OPENCODE_CONTEXT_TOAST; readonly signal: AbortSignal }): Promise<unknown>;
  };
}

interface OpenCodePluginInput {
  readonly directory: string;
  readonly client: OpenCodePluginClient;
}

interface OpenCodePluginHooks {
  readonly dispose: () => Promise<void>;
  readonly event: (input: { readonly event: unknown }) => Promise<void>;
  readonly 'chat.message': (
    input: {
      readonly sessionID: string;
      readonly messageID?: string | undefined;
    },
    output: {
      readonly message: OpenCodeUserMessage;
      readonly parts: readonly OpenCodeTextPart[];
    },
  ) => Promise<void>;
  readonly 'experimental.chat.system.transform': (
    input: {
      readonly sessionID?: string | undefined;
    },
    output: { readonly system: string[] },
  ) => Promise<void>;
}

interface PreparedTurn {
  readonly connectorInstallationId: string;
  readonly client: AgentConnectorCoreClient;
  readonly bindingSecret: string;
  readonly decision: AgentConnectorPreflightResponse;
}

interface TurnSystemContext {
  injected: boolean;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly runId: string;
  readonly exposureId: string;
  readonly prepared: PreparedTurn;
}

function defaultOpenCodeConfigDir(): string {
  const home = homedir();
  return process.env['OPENCODE_CONFIG_DIR'] ?? join(process.env['XDG_CONFIG_HOME'] ?? join(home, '.config'), 'opencode');
}

export function defaultOpenCodePluginBridgeEnvironment(): OpenCodePluginBridgeEnvironment {
  const configDir = defaultOpenCodeConfigDir();
  return {
    dataDir: process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir(),
    installationIdPath: join(configDir, 'plugins', OPENCODE_INSTALLATION_ID_FILENAME),
    bridgeRequestId: randomUUID,
  };
}

function errorCode(error: unknown, defaultCode: string): string {
  const candidate = error instanceof CoreClientError ? error.code : defaultCode;
  return /^[A-Z0-9_]+$/u.test(candidate) ? candidate : defaultCode;
}

async function boundedOpenCodeHostCall<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutCode: string): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new CoreClientError(timeoutCode, 'OpenCode host call exceeded its local settlement budget');
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
      reject(timeoutError);
    }, OPENCODE_HOST_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } catch (error) {
    if (timedOut) throw timeoutError;
    throw error;
  } finally {
    clearTimeout(timeout!);
  }
}

function recordGapMarker(environment: OpenCodePluginBridgeEnvironment, eventKind: string, cause: unknown, defaultCode: string): void {
  if (
    !appendAgentConnectorGapMarker(environment.dataDir, {
      agentType: OPENCODE_CONNECTOR_IDENTITY.agentType,
      source: 'opencode-plugin-bridge',
      eventKind,
      errorCode: errorCode(cause, defaultCode),
    })
  ) {
    process.stderr.write(`sapilume-opencode plugin: gap marker could not be persisted (${defaultCode})\n`);
  }
}

export function readOpenCodeInstallationId(installationIdPath: string): string {
  const value = readUtf8RegularFileNoFollow(installationIdPath, 4 * 1024).content.trim();
  if (!OPENCODE_INSTALLATION_ID_PATTERN.test(value)) {
    throw new CoreClientError('OPENCODE_INSTALLATION_IDENTITY_INVALID', 'OpenCode plugin installation identity is invalid');
  }
  return value;
}

async function withAvailableCore<T>(environment: OpenCodePluginBridgeEnvironment, operation: () => Promise<T>): Promise<T> {
  return withDesktopCoreAvailability(
    {
      dataDir: environment.dataDir,
      coreServiceDefinitionPath: environment.coreServiceDefinitionPath,
    },
    operation,
  );
}

async function bindingSecret(handshake: { readonly bindingKeychainAccount: string | null }, environment: OpenCodePluginBridgeEnvironment): Promise<string> {
  if (handshake.bindingKeychainAccount === null) {
    throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret account is missing');
  }
  const secret = await (environment.credentialReader ?? defaultCredentialReader())(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount);
  if (secret === null) {
    throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret is missing from the secure store');
  }
  return secret;
}

function visibleText(parts: readonly OpenCodeTextPart[]): string | null {
  if (parts.length > MAX_VISIBLE_MESSAGE_PARTS) return null;
  const text: string[] = [];
  let byteLength = 0;
  for (const part of parts) {
    if (part.type !== 'text' || typeof part.text !== 'string') continue;
    const separatorBytes = text.length === 0 ? 0 : 1;
    const partBytes = Buffer.byteLength(part.text, 'utf8');
    if (partBytes > AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES - byteLength - separatorBytes) return null;
    text.push(part.text);
    byteLength += separatorBytes + partBytes;
  }
  return text.length === 0 ? null : text.join('\n');
}

function eventRecord(event: unknown): { readonly type: string; readonly properties: Record<string, unknown> } | null {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return null;
  const candidate = event as Record<string, unknown>;
  if (
    typeof candidate['type'] !== 'string' ||
    typeof candidate['properties'] !== 'object' ||
    candidate['properties'] === null ||
    Array.isArray(candidate['properties'])
  ) {
    return null;
  }
  return { type: candidate['type'], properties: candidate['properties'] as Record<string, unknown> };
}

function nativeIdentifier(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  return typeof value === 'string' && value.length > 0 && value.length <= AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH ? value : null;
}

function isNativeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH;
}

/** Stateless bridge logic; all durable permission, session and content state remains in Core. */
class OpenCodePluginBridge {
  constructor(private readonly environment: OpenCodePluginBridgeEnvironment) {}

  async sessionStarted(nativeSessionId: string): Promise<void> {
    const connectorInstallationId = readOpenCodeInstallationId(this.environment.installationIdPath);
    await withAvailableCore(this.environment, async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: this.environment.dataDir,
        credentialReader: this.environment.credentialReader ?? defaultCredentialReader(),
      });
      const handshake = await client.bootstrap({
        ...OPENCODE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId,
        lifecycleSource: 'STARTUP',
      });
      requireConnectorInstallationIdentity(handshake);
    });
  }

  async sessionEnded(nativeSessionId: string, reason: string): Promise<void> {
    const connectorInstallationId = readOpenCodeInstallationId(this.environment.installationIdPath);
    await withAvailableCore(this.environment, async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: this.environment.dataDir,
        credentialReader: this.environment.credentialReader ?? defaultCredentialReader(),
      });
      await client.sessionEnded({ ...OPENCODE_CONNECTOR_IDENTITY, connectorInstallationId, nativeSessionId, reason });
    });
  }

  async prepare(input: {
    readonly nativeSessionId: string;
    readonly nativeTurnId: string;
    readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    readonly cwdHint: string | null;
  }): Promise<PreparedTurn | null> {
    const connectorInstallationId = readOpenCodeInstallationId(this.environment.installationIdPath);
    return withAvailableCore(this.environment, async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: this.environment.dataDir,
        credentialReader: this.environment.credentialReader ?? defaultCredentialReader(),
      });
      const handshake = await client.bootstrap({
        ...OPENCODE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
        lifecycleSource: null,
      });
      requireConnectorInstallationIdentity(handshake);
      if (handshake.outcome !== 'CONNECTED') return null;
      const secret = await bindingSecret(handshake, this.environment);
      const decision = await client.preflight(
        {
          ...OPENCODE_CONNECTOR_IDENTITY,
          connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId,
          eventKind: input.eventKind,
          cwdHint: input.cwdHint,
        },
        secret,
      );
      if (input.eventKind === 'USER_PROMPT_SUBMITTED' && (decision.captureEligible || decision.contextEligible)) {
        await client.observeRunBoundary(
          {
            ...OPENCODE_CONNECTOR_IDENTITY,
            connectorInstallationId,
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: input.nativeTurnId,
            eventId: runBoundaryEventId('START', input.nativeSessionId, input.nativeTurnId),
            boundary: 'START',
            observedAtMs: Date.now(),
          },
          secret,
        );
      }
      return { connectorInstallationId, client, bindingSecret: secret, decision };
    });
  }

  async deliverUserTurn(input: {
    readonly prepared: PreparedTurn;
    readonly nativeSessionId: string;
    readonly nativeTurnId: string;
    readonly cwdHint: string | null;
    readonly payload: string;
    readonly deliverContext: boolean;
  }): Promise<TurnSystemContext | null> {
    const { prepared } = input;
    let contextText: string | null = null;
    let deliveryIdentity: { readonly runId: string; readonly exposureId: string } | null = null;
    if (input.deliverContext && prepared.decision.contextEligible) {
      try {
        const delivery = await prepared.client.deliverContext(
          {
            ...OPENCODE_CONNECTOR_IDENTITY,
            connectorInstallationId: prepared.connectorInstallationId,
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: input.nativeTurnId,
            taskText: input.payload,
            cwdHint: input.cwdHint,
          },
          prepared.bindingSecret,
        );
        contextText = agentConnectorContextForInjection(delivery);
        if (contextText !== null && delivery.runId !== null && delivery.exposureId !== null) {
          deliveryIdentity = { runId: delivery.runId, exposureId: delivery.exposureId };
        }
      } catch (contextError) {
        recordGapMarker(this.environment, 'USER_PROMPT_SUBMITTED', contextError, 'CONTEXT_DELIVERY_FAILED');
      }
    }
    if (prepared.decision.captureEligible) {
      try {
        const acceptance = await prepared.client.event(
          {
            schemaVersion: 2,
            ...OPENCODE_CONNECTOR_IDENTITY,
            connectorInstallationId: prepared.connectorInstallationId,
            nativeSessionId: input.nativeSessionId,
            nativeTurnId: input.nativeTurnId,
            eventKind: 'USER_PROMPT_SUBMITTED',
            role: 'USER',
            finality: null,
            bridgeRequestId: this.environment.bridgeRequestId(),
            cursor: null,
            gap: null,
            cwdHint: input.cwdHint,
            payload: input.payload,
            occurredAtMs: null,
            capturedAtMs: Date.now(),
          },
          prepared.bindingSecret,
        );
        if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
          recordGapMarker(this.environment, 'USER_PROMPT_SUBMITTED', acceptance.outcome, acceptance.outcome);
        }
      } catch (captureError) {
        recordGapMarker(this.environment, 'USER_PROMPT_SUBMITTED', captureError, 'CAPTURE_DELIVERY_FAILED');
      }
    }
    return contextText === null || deliveryIdentity === null
      ? null
      : {
          injected: false,
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId,
          runId: deliveryIdentity.runId,
          exposureId: deliveryIdentity.exposureId,
          prepared,
        };
  }

  async replayContext(context: TurnSystemContext): Promise<string | null> {
    const delivery = await context.prepared.client.replayContext(
      {
        ...OPENCODE_CONNECTOR_IDENTITY,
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

  async reportContextHandoff(context: TurnSystemContext, handoff: 'REPORTED' | 'FAILED'): Promise<void> {
    await context.prepared.client.reportContextHandoff(
      {
        ...OPENCODE_CONNECTOR_IDENTITY,
        connectorInstallationId: context.prepared.connectorInstallationId,
        nativeSessionId: context.nativeSessionId,
        nativeTurnId: context.nativeTurnId,
        runId: context.runId,
        exposureId: context.exposureId,
        reportId: contextHandoffReportId(context.exposureId, handoff),
        handoff,
        observedAtMs: Date.now(),
      },
      context.prepared.bindingSecret,
    );
  }

  async captureAssistantTurn(input: {
    readonly prepared: PreparedTurn;
    readonly nativeSessionId: string;
    readonly nativeTurnId: string;
    readonly cwdHint: string | null;
    readonly payload: string;
    readonly occurredAtMs: number | null;
  }): Promise<void> {
    await input.prepared.client.observeRunBoundary(
      {
        ...OPENCODE_CONNECTOR_IDENTITY,
        connectorInstallationId: input.prepared.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId,
        eventId: runBoundaryEventId('TERMINAL', input.nativeSessionId, input.nativeTurnId),
        boundary: 'TERMINAL',
        observedAtMs: Date.now(),
      },
      input.prepared.bindingSecret,
    );
    if (!input.prepared.decision.captureEligible) return;
    const acceptance = await input.prepared.client.event(
      {
        schemaVersion: 2,
        ...OPENCODE_CONNECTOR_IDENTITY,
        connectorInstallationId: input.prepared.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        role: 'ASSISTANT',
        finality: 'TERMINAL',
        bridgeRequestId: this.environment.bridgeRequestId(),
        cursor: null,
        gap: null,
        cwdHint: input.cwdHint,
        payload: input.payload,
        occurredAtMs: input.occurredAtMs,
        capturedAtMs: Date.now(),
      },
      input.prepared.bindingSecret,
    );
    if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
      recordGapMarker(this.environment, 'ASSISTANT_STOP_OBSERVED', acceptance.outcome, acceptance.outcome);
    }
  }

  gap(eventKind: string, cause: unknown, defaultCode: string): void {
    recordGapMarker(this.environment, eventKind, cause, defaultCode);
  }
}

/**
 * The official OpenCode plugin surface: no headless server, ACP, UI automation
 * or private database participates. The transient sets only coordinate one
 * host callback with the following hook callback; Core remains every durable
 * session, permission, Context and content owner.
 */
export function createSapilumeOpenCodePlugin(options: OpenCodePluginFactoryOptions = {}): (input: OpenCodePluginInput) => Promise<OpenCodePluginHooks> {
  return async (input) => {
    const environment = { ...defaultOpenCodePluginBridgeEnvironment(), ...options.bridgeEnvironment };
    const bridge = new OpenCodePluginBridge(environment);
    const activeSessions = new Set<string>();
    const turnSystemContexts = new Map<string, TurnSystemContext>();
    const contextTransformDrainRequired = new Set<string>();
    const sessionOperations = new Map<string, Promise<void>>();
    let queuedSessionOperationCount = 0;
    const enqueueSessionOperation = async <T>(sessionId: string, operation: () => Promise<T>): Promise<T | null> => {
      if (queuedSessionOperationCount >= MAX_TRACKED_NATIVE_SESSIONS) {
        bridge.gap('SESSION_OPERATION', new Error('native session operation capacity was reached'), 'OPENCODE_SESSION_TRACKING_CAPACITY_REACHED');
        return null;
      }
      queuedSessionOperationCount += 1;
      const predecessor = sessionOperations.get(sessionId) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const completion = new Promise<void>((resolve) => {
        release = resolve;
      });
      sessionOperations.set(sessionId, completion);
      await predecessor;
      try {
        return await operation();
      } finally {
        queuedSessionOperationCount -= 1;
        release();
        if (sessionOperations.get(sessionId) === completion) sessionOperations.delete(sessionId);
      }
    };
    const end = async (sessionId: string, reason: string): Promise<void> => {
      activeSessions.delete(sessionId);
      turnSystemContexts.delete(sessionId);
      contextTransformDrainRequired.delete(sessionId);
      try {
        await bridge.sessionEnded(sessionId, reason);
      } catch (error) {
        bridge.gap('SESSION_ENDED', error, 'OPENCODE_SESSION_END_FAILED');
      }
    };
    const trackSession = async (sessionId: string): Promise<void> => {
      if (activeSessions.delete(sessionId)) {
        activeSessions.add(sessionId);
        return;
      }
      if (activeSessions.size === MAX_TRACKED_NATIVE_SESSIONS) {
        const oldestSessionId = activeSessions.values().next().value;
        if (oldestSessionId !== undefined) {
          // Reserve the replacement slot before awaiting Core so concurrent
          // host callbacks cannot briefly grow this bridge-local set.
          activeSessions.delete(oldestSessionId);
          turnSystemContexts.delete(oldestSessionId);
          contextTransformDrainRequired.delete(oldestSessionId);
          activeSessions.add(sessionId);
          try {
            await bridge.sessionEnded(oldestSessionId, 'opencode_session_capacity_evicted');
          } catch (error) {
            bridge.gap('SESSION_ENDED', error, 'OPENCODE_SESSION_END_FAILED');
          }
          bridge.gap('SESSION_ENDED', new Error('native session tracking capacity was reached'), 'OPENCODE_SESSION_TRACKING_CAPACITY_REACHED');
          return;
        }
      }
      activeSessions.add(sessionId);
    };
    const start = async (sessionId: string): Promise<void> => {
      await trackSession(sessionId);
      try {
        await bridge.sessionStarted(sessionId);
      } catch (error) {
        bridge.gap('SESSION_STARTED', error, 'OPENCODE_SESSION_START_FAILED');
      }
    };
    const captureAssistant = async (message: OpenCodeAssistantMessage): Promise<void> => {
      let prepared: PreparedTurn | null;
      try {
        prepared = await bridge.prepare({
          nativeSessionId: message.sessionID,
          nativeTurnId: message.parentID,
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          cwdHint: input.directory,
        });
      } catch (error) {
        bridge.gap('ASSISTANT_STOP_OBSERVED', error, 'OPENCODE_ASSISTANT_PREFLIGHT_FAILED');
        return;
      }
      if (prepared === null || !prepared.decision.captureEligible) return;
      try {
        const response = await boundedOpenCodeHostCall(
          (signal) =>
            input.client.session.message({
              path: { id: message.sessionID, messageID: message.id },
              signal,
            }),
          'OPENCODE_ASSISTANT_MESSAGE_TIMEOUT',
        );
        const result = response.data;
        if (
          result?.info.id !== message.id ||
          result.info.sessionID !== message.sessionID ||
          result.info.role !== 'assistant' ||
          result.info.parentID !== message.parentID
        ) {
          bridge.gap('ASSISTANT_STOP_OBSERVED', new Error('message identity mismatch'), 'OPENCODE_ASSISTANT_MESSAGE_INVALID');
          return;
        }
        const payload = visibleText(result.parts);
        if (payload === null) {
          bridge.gap('ASSISTANT_STOP_OBSERVED', new Error('visible text unavailable'), 'OPENCODE_ASSISTANT_VISIBLE_TEXT_UNAVAILABLE');
          return;
        }
        await bridge.captureAssistantTurn({
          prepared,
          nativeSessionId: message.sessionID,
          nativeTurnId: message.parentID,
          cwdHint: input.directory,
          payload,
          occurredAtMs: message.time.completed,
        });
      } catch (error) {
        bridge.gap('ASSISTANT_STOP_OBSERVED', error, 'OPENCODE_ASSISTANT_CAPTURE_FAILED');
      }
    };
    return {
      dispose: async () => {
        await Promise.all([...sessionOperations.values()]);
        await Promise.all([...activeSessions].map((sessionId) => enqueueSessionOperation(sessionId, () => end(sessionId, 'opencode_plugin_disposed'))));
      },
      event: async ({ event }) => {
        const parsed = eventRecord(event);
        if (parsed === null) return;
        if (parsed.type === 'session.created') {
          const info = parsed.properties['info'];
          if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
            const sessionId = nativeIdentifier(info as Record<string, unknown>, 'id');
            if (sessionId !== null) await enqueueSessionOperation(sessionId, () => start(sessionId));
          }
          return;
        }
        if (parsed.type === 'session.deleted') {
          const info = parsed.properties['info'];
          if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
            const sessionId = nativeIdentifier(info as Record<string, unknown>, 'id');
            if (sessionId !== null) await enqueueSessionOperation(sessionId, () => end(sessionId, 'opencode_session_deleted'));
          }
          return;
        }
        if (parsed.type !== 'message.updated') return;
        const info = parsed.properties['info'];
        if (typeof info !== 'object' || info === null || Array.isArray(info)) return;
        const record = info as Record<string, unknown>;
        const id = nativeIdentifier(record, 'id');
        const sessionID = nativeIdentifier(record, 'sessionID');
        const role = record['role'];
        const parentID = nativeIdentifier(record, 'parentID');
        const time = record['time'];
        if (
          id === null ||
          sessionID === null ||
          role !== 'assistant' ||
          parentID === null ||
          typeof time !== 'object' ||
          time === null ||
          Array.isArray(time)
        ) {
          if (role === 'assistant') {
            bridge.gap('ASSISTANT_STOP_OBSERVED', new Error('assistant parent message is missing'), 'OPENCODE_ASSISTANT_PARENT_INVALID');
          }
          return;
        }
        const created = (time as Record<string, unknown>)['created'];
        const completed = (time as Record<string, unknown>)['completed'];
        if (
          typeof created !== 'number' ||
          typeof completed !== 'number' ||
          !Number.isSafeInteger(created) ||
          !Number.isSafeInteger(completed) ||
          completed < created
        )
          return;
        await enqueueSessionOperation(sessionID, async () => {
          await trackSession(sessionID);
          await captureAssistant({ id, sessionID, parentID, role, time: { created, completed } });
        });
      },
      'chat.message': async (event, output) => {
        const message = output.message;
        if (
          message.role !== 'user' ||
          !isNativeIdentifier(event.sessionID) ||
          !isNativeIdentifier(message.id) ||
          !isNativeIdentifier(message.sessionID) ||
          message.sessionID !== event.sessionID ||
          (event.messageID !== undefined && message.id !== event.messageID)
        ) {
          if (isNativeIdentifier(event.sessionID)) {
            turnSystemContexts.delete(event.sessionID);
            if (activeSessions.has(event.sessionID)) contextTransformDrainRequired.add(event.sessionID);
          }
          bridge.gap('USER_PROMPT_SUBMITTED', new Error('message identity mismatch'), 'OPENCODE_USER_MESSAGE_INVALID');
          return;
        }
        if (queuedSessionOperationCount >= MAX_TRACKED_NATIVE_SESSIONS) {
          turnSystemContexts.delete(message.sessionID);
          if (activeSessions.has(message.sessionID)) contextTransformDrainRequired.add(message.sessionID);
        }
        await enqueueSessionOperation(message.sessionID, async () => {
          await trackSession(message.sessionID);
          const pendingContext = turnSystemContexts.get(message.sessionID)?.injected === false;
          turnSystemContexts.delete(message.sessionID);
          const waitingForEarlierTransform = pendingContext || contextTransformDrainRequired.has(message.sessionID);
          if (waitingForEarlierTransform) {
            contextTransformDrainRequired.add(message.sessionID);
            bridge.gap(
              'USER_PROMPT_SUBMITTED',
              new Error('an earlier same-session Context transform remains unconsumed'),
              'OPENCODE_CONTEXT_TRANSFORM_UNCONSUMED',
            );
          }
          let prepared: PreparedTurn | null;
          try {
            prepared = await bridge.prepare({
              nativeSessionId: message.sessionID,
              nativeTurnId: message.id,
              eventKind: 'USER_PROMPT_SUBMITTED',
              cwdHint: input.directory,
            });
          } catch (error) {
            bridge.gap('USER_PROMPT_SUBMITTED', error, 'OPENCODE_USER_PREFLIGHT_FAILED');
            return;
          }
          if (!activeSessions.has(message.sessionID) || prepared === null || (!prepared.decision.captureEligible && !prepared.decision.contextEligible)) return;
          const payload = visibleText(output.parts);
          if (payload === null) {
            bridge.gap('USER_PROMPT_SUBMITTED', new Error('visible text unavailable'), 'OPENCODE_USER_VISIBLE_TEXT_UNAVAILABLE');
            return;
          }
          try {
            const context = await bridge.deliverUserTurn({
              prepared,
              nativeSessionId: message.sessionID,
              nativeTurnId: message.id,
              cwdHint: input.directory,
              payload,
              deliverContext: !waitingForEarlierTransform,
            });
            if (context !== null && activeSessions.has(message.sessionID)) {
              turnSystemContexts.set(message.sessionID, context);
            }
          } catch (error) {
            bridge.gap('USER_PROMPT_SUBMITTED', error, 'OPENCODE_USER_CAPTURE_FAILED');
          }
        });
      },
      'experimental.chat.system.transform': async ({ sessionID }, output) => {
        if (!isNativeIdentifier(sessionID)) return;
        await enqueueSessionOperation(sessionID, async () => {
          if (contextTransformDrainRequired.delete(sessionID)) {
            turnSystemContexts.delete(sessionID);
            return;
          }
          const context = turnSystemContexts.get(sessionID);
          if (context === undefined) return;
          turnSystemContexts.delete(sessionID);
          let text: string | null;
          try {
            text = await bridge.replayContext(context);
          } catch (error) {
            bridge.gap('CONTEXT_HANDOFF', error, 'OPENCODE_CONTEXT_REPLAY_FAILED');
            return;
          }
          if (text === null) return;
          try {
            output.system.push(text);
          } catch (error) {
            try {
              await bridge.reportContextHandoff(context, 'FAILED');
            } catch (reportError) {
              bridge.gap('CONTEXT_HANDOFF', reportError, 'OPENCODE_CONTEXT_HANDOFF_REPORT_FAILED');
            }
            bridge.gap('CONTEXT_HANDOFF', error, 'OPENCODE_CONTEXT_HANDOFF_FAILED');
            return;
          }
          // Title and primary calls share one turn reference; every injection above revalidates it.
          turnSystemContexts.set(sessionID, context);
          if (context.injected) return;
          context.injected = true;
          try {
            await bridge.reportContextHandoff(context, 'REPORTED');
          } catch (error) {
            bridge.gap('CONTEXT_HANDOFF', error, 'OPENCODE_CONTEXT_HANDOFF_REPORT_FAILED');
          }
          try {
            await boundedOpenCodeHostCall((signal) => input.client.tui.showToast({ body: OPENCODE_CONTEXT_TOAST, signal }), 'OPENCODE_TUI_NOTICE_TIMEOUT');
          } catch (error) {
            bridge.gap('USER_PROMPT_SUBMITTED', error, 'OPENCODE_TUI_NOTICE_FAILED');
          }
        });
      },
    };
  };
}

export default createSapilumeOpenCodePlugin();
