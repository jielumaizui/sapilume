import { randomUUID } from 'node:crypto';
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
import { OPENCLAW_INSTALLATION_ID_PATTERN, openClawInstallationIdPathForDataDir } from '@sapilume/contracts/openclaw-connector-extension-contract';

const OPENCLAW_CONNECTOR_IDENTITY = {
  agentType: 'openclaw',
  surfaceId: 'im-gateway',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'openclaw', surfaceId: 'im-gateway' }),
} as const;
const MAX_TRACKED_TURNS = 128;
const MAX_PENDING_HOOKS = 128;
const MAX_VISIBLE_MESSAGE_PARTS = 4_096;

export interface OpenClawPluginBridgeEnvironment {
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly credentialReader?: CredentialReader | undefined;
  readonly bridgeRequestId: () => string;
}

export interface OpenClawPluginFactoryOptions {
  readonly bridgeEnvironment?: Partial<OpenClawPluginBridgeEnvironment> | undefined;
}

interface OpenClawHookContext {
  readonly sessionKey?: unknown;
  readonly runId?: unknown;
}

interface OpenClawAgentEndEvent {
  readonly sessionKey?: unknown;
  readonly runId?: unknown;
  readonly success?: unknown;
  readonly messages?: unknown;
}

interface OpenClawSessionEndEvent {
  readonly sessionKey?: unknown;
  readonly reason?: unknown;
}

interface OpenClawPluginApi {
  on(
    name: 'agent_turn_prepare',
    handler: (
      event: { readonly prompt?: unknown; readonly sessionKey?: unknown; readonly runId?: unknown },
      context: OpenClawHookContext,
    ) => Promise<{ readonly appendContext: string } | void>,
  ): void;
  on(name: 'agent_end', handler: (event: OpenClawAgentEndEvent, context: OpenClawHookContext) => Promise<void>): void;
  on(name: 'session_end', handler: (event: OpenClawSessionEndEvent, context: OpenClawHookContext) => Promise<void>): void;
}

interface OpenClawPluginShape {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  register(api: OpenClawPluginApi): void;
}

interface PreparedTurn {
  readonly connectorInstallationId: string;
  readonly client: AgentConnectorCoreClient;
  readonly bindingSecret: string;
  readonly decision: AgentConnectorPreflightResponse;
}

interface TrackedTurn {
  readonly nativeSessionId: string;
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

export function defaultOpenClawPluginBridgeEnvironment(): OpenClawPluginBridgeEnvironment {
  const dataDir = process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir();
  return {
    dataDir,
    installationIdPath: openClawInstallationIdPathForDataDir(dataDir),
    bridgeRequestId: randomUUID,
  };
}

function validIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && !value.startsWith('-') && Buffer.byteLength(value, 'utf8') <= AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH
  );
}

function errorCode(error: unknown, fallback: string): string {
  const candidate = error instanceof CoreClientError ? error.code : fallback;
  return /^[A-Z0-9_]+$/u.test(candidate) ? candidate : fallback;
}

function gap(environment: OpenClawPluginBridgeEnvironment, eventKind: string, error: unknown, fallback: string): void {
  if (
    !appendAgentConnectorGapMarker(environment.dataDir, {
      agentType: OPENCLAW_CONNECTOR_IDENTITY.agentType,
      source: 'openclaw-native-plugin',
      eventKind,
      errorCode: errorCode(error, fallback),
    })
  ) {
    process.stderr.write(`sapilume-openclaw plugin: gap marker could not be persisted (${fallback})\n`);
  }
}

/** Reads only the installer-owned, non-secret bridge identity. */
export function readOpenClawInstallationId(path: string): string {
  const value = readUtf8RegularFileNoFollow(path, 4 * 1024).content.trim();
  if (!OPENCLAW_INSTALLATION_ID_PATTERN.test(value)) {
    throw new CoreClientError('OPENCLAW_INSTALLATION_IDENTITY_INVALID', 'OpenClaw plugin installation identity is invalid');
  }
  return value;
}

async function bindingSecret(handshake: { readonly bindingKeychainAccount: string | null }, environment: OpenClawPluginBridgeEnvironment): Promise<string> {
  if (handshake.bindingKeychainAccount === null) {
    throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret account is missing');
  }
  const value = await (environment.credentialReader ?? defaultCredentialReader())(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount);
  if (value === null) throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret is missing from the secure store');
  return value;
}

function visibleText(content: unknown): string | null {
  if (typeof content === 'string') {
    return Buffer.byteLength(content, 'utf8') <= AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES && content.length > 0 ? content : null;
  }
  if (!Array.isArray(content) || content.length > MAX_VISIBLE_MESSAGE_PARTS) return null;
  const parts: string[] = [];
  let bytes = 0;
  for (const value of content) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (record['type'] !== 'text' || typeof record['text'] !== 'string') continue;
    const next = Buffer.byteLength(record['text'], 'utf8') + (parts.length === 0 ? 0 : 1);
    if (bytes + next > AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES) return null;
    parts.push(record['text']);
    bytes += next;
  }
  return parts.length === 0 ? null : parts.join('\n');
}

/** The raw hook's terminal assistant message is authoritative only at agent_end. */
function terminalAssistantText(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length > MAX_VISIBLE_MESSAGE_PARTS) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const value = messages[index];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const message = value as Record<string, unknown>;
    if (message['role'] === 'assistant') return visibleText(message['content']);
  }
  return null;
}

function matchingIdentifier(eventValue: unknown, contextValue: unknown): string | null {
  if (eventValue !== undefined && contextValue !== undefined) {
    return validIdentifier(eventValue) && validIdentifier(contextValue) && eventValue === contextValue ? eventValue : null;
  }
  return validIdentifier(eventValue) ? eventValue : validIdentifier(contextValue) ? contextValue : null;
}

class OpenClawPluginBridge {
  constructor(private readonly environment: OpenClawPluginBridgeEnvironment) {}

  async prepare(nativeSessionId: string, nativeTurnId: string): Promise<PreparedTurn | null> {
    const connectorInstallationId = readOpenClawInstallationId(this.environment.installationIdPath);
    return withDesktopCoreAvailability({ dataDir: this.environment.dataDir }, async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: this.environment.dataDir,
        credentialReader: this.environment.credentialReader ?? defaultCredentialReader(),
      });
      const handshake = await client.bootstrap({
        ...OPENCLAW_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId,
        lifecycleSource: 'STARTUP',
      });
      requireConnectorInstallationIdentity(handshake);
      if (handshake.outcome !== 'CONNECTED') return null;
      const secret = await bindingSecret(handshake, this.environment);
      const decision = await client.preflight(
        {
          ...OPENCLAW_CONNECTOR_IDENTITY,
          connectorInstallationId,
          nativeSessionId,
          nativeTurnId,
          eventKind: 'USER_PROMPT_SUBMITTED',
          cwdHint: null,
        },
        secret,
      );
      if (decision.captureEligible || decision.contextEligible) {
        await client.observeRunBoundary(
          {
            ...OPENCLAW_CONNECTOR_IDENTITY,
            connectorInstallationId,
            nativeSessionId,
            nativeTurnId,
            eventId: runBoundaryEventId('START', nativeSessionId, nativeTurnId),
            boundary: 'START',
            observedAtMs: Date.now(),
          },
          secret,
        );
      }
      return { connectorInstallationId, client, bindingSecret: secret, decision };
    });
  }

  async captureUser(prepared: PreparedTurn, nativeSessionId: string, nativeTurnId: string, payload: string): Promise<PreparedContextHandoff | null> {
    let contextText: string | null = null;
    let deliveryIdentity: { readonly runId: string; readonly exposureId: string } | null = null;
    if (prepared.decision.contextEligible) {
      try {
        const delivery = await prepared.client.deliverContext(
          {
            ...OPENCLAW_CONNECTOR_IDENTITY,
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
            ...OPENCLAW_CONNECTOR_IDENTITY,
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
        ...OPENCLAW_CONNECTOR_IDENTITY,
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
        ...OPENCLAW_CONNECTOR_IDENTITY,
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

  async finishRun(prepared: PreparedTurn, nativeSessionId: string, nativeTurnId: string, event: OpenClawAgentEndEvent): Promise<void> {
    const boundary = event.success === true ? 'TERMINAL' : 'UNKNOWN';
    await prepared.client.observeRunBoundary(
      {
        ...OPENCLAW_CONNECTOR_IDENTITY,
        connectorInstallationId: prepared.connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        eventId: runBoundaryEventId(boundary, nativeSessionId, nativeTurnId),
        boundary,
        observedAtMs: Date.now(),
      },
      prepared.bindingSecret,
    );
    if (boundary === 'UNKNOWN') return;
    const decision = await prepared.client.preflight(
      {
        ...OPENCLAW_CONNECTOR_IDENTITY,
        connectorInstallationId: prepared.connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        cwdHint: null,
      },
      prepared.bindingSecret,
    );
    if (!decision.captureEligible) return;
    const payload = terminalAssistantText(event.messages);
    if (payload === null) {
      gap(
        this.environment,
        'ASSISTANT_STOP_OBSERVED',
        new Error('OpenClaw terminal assistant visible text is unavailable'),
        'OPENCLAW_ASSISTANT_VISIBLE_TEXT_UNAVAILABLE',
      );
      return;
    }
    const acceptance = await prepared.client.event(
      {
        schemaVersion: 2,
        nativeEvent: null,
        ...OPENCLAW_CONNECTOR_IDENTITY,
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

  async endSession(nativeSessionId: string, reason: string): Promise<void> {
    const connectorInstallationId = readOpenClawInstallationId(this.environment.installationIdPath);
    await withDesktopCoreAvailability({ dataDir: this.environment.dataDir }, async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: this.environment.dataDir,
        credentialReader: this.environment.credentialReader ?? defaultCredentialReader(),
      });
      await client.sessionEnded({ ...OPENCLAW_CONNECTOR_IDENTITY, connectorInstallationId, nativeSessionId, reason });
    });
  }
}

/**
 * Registers only OpenClaw's documented lifecycle hooks. The process-local map
 * coordinates a live run and is bounded; Core owns all durable state while the
 * public native transcript remains OpenClaw's history owner.
 */
export function createSapilumeOpenClawPlugin(options: OpenClawPluginFactoryOptions = {}): OpenClawPluginShape {
  const environment = { ...defaultOpenClawPluginBridgeEnvironment(), ...options.bridgeEnvironment };
  const bridge = new OpenClawPluginBridge(environment);
  const turns = new Map<string, TrackedTurn>();
  let serial = Promise.resolve();
  let pendingHooks = 0;
  const enqueue = async <T>(eventKind: string, operation: () => Promise<T>): Promise<T | undefined> => {
    if (process.platform === 'win32' && pendingHooks >= MAX_PENDING_HOOKS) {
      gap(environment, eventKind, new Error('OpenClaw hook capacity reached'), 'OPENCLAW_HOOK_CAPACITY_REACHED');
      return;
    }
    pendingHooks += 1;
    const previous = serial;
    let release!: () => void;
    serial = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      return await operation();
    } finally {
      pendingHooks -= 1;
      release();
    }
  };
  return {
    id: 'sapilume-openclaw',
    name: 'Sapilume OpenClaw',
    description: 'Delivers Sapilume Context and captures consented OpenClaw IM/Gateway turns.',
    register(api): void {
      api.on('agent_turn_prepare', (event, context) =>
        enqueue('USER_PROMPT_SUBMITTED', async () => {
          const nativeSessionId = matchingIdentifier(event.sessionKey, context.sessionKey);
          const nativeTurnId = matchingIdentifier(event.runId, context.runId);
          if (nativeSessionId === null || nativeTurnId === null) {
            gap(
              environment,
              'USER_PROMPT_SUBMITTED',
              new Error('OpenClaw prepare hook lacks an exact sessionKey/runId pair'),
              'OPENCLAW_TURN_IDENTITY_UNAVAILABLE',
            );
            return;
          }
          const tracked = turns.get(nativeTurnId);
          if (tracked !== undefined) {
            if (tracked.nativeSessionId !== nativeSessionId) {
              gap(environment, 'USER_PROMPT_SUBMITTED', new Error('OpenClaw reused one runId across native sessions'), 'OPENCLAW_TURN_IDENTITY_CONFLICT');
              return;
            }
            try {
              if (tracked.context === null) return;
              const text = await bridge.replayContext(tracked.context);
              if (text === null) return;
              const output = { appendContext: text };
              try {
                await bridge.reportContextHandoff(tracked.context);
              } catch (error) {
                gap(environment, 'CONTEXT_HANDOFF', error, 'OPENCLAW_CONTEXT_HANDOFF_REPORT_FAILED');
              }
              return output;
            } catch (error) {
              gap(environment, 'USER_PROMPT_SUBMITTED', error, 'OPENCLAW_CONTEXT_REPLAY_FAILED');
              return;
            }
          }
          if (turns.size >= MAX_TRACKED_TURNS) {
            gap(environment, 'USER_PROMPT_SUBMITTED', new Error('OpenClaw pending turn capacity reached'), 'OPENCLAW_PENDING_TURN_CAPACITY_REACHED');
            return;
          }
          try {
            const prepared = await bridge.prepare(nativeSessionId, nativeTurnId);
            if (prepared === null || (!prepared.decision.captureEligible && !prepared.decision.contextEligible)) return;
            // Never dereference the native prompt until Core preflight has
            // authorized this exact runId.
            const payload = visibleText(event.prompt);
            if (payload === null) {
              gap(environment, 'USER_PROMPT_SUBMITTED', new Error('OpenClaw visible prompt is unavailable'), 'OPENCLAW_USER_VISIBLE_TEXT_UNAVAILABLE');
              return;
            }
            const context = await bridge.captureUser(prepared, nativeSessionId, nativeTurnId, payload);
            turns.set(nativeTurnId, { nativeSessionId, prepared, context });
            if (context === null) return;
            const text = await bridge.replayContext(context);
            if (text === null) return;
            const output = { appendContext: text };
            try {
              await bridge.reportContextHandoff(context);
            } catch (error) {
              gap(environment, 'CONTEXT_HANDOFF', error, 'OPENCLAW_CONTEXT_HANDOFF_REPORT_FAILED');
            }
            return output;
          } catch (error) {
            gap(environment, 'USER_PROMPT_SUBMITTED', error, 'OPENCLAW_USER_CAPTURE_FAILED');
            return;
          }
        }),
      );
      api.on('agent_end', (event, context) =>
        enqueue('ASSISTANT_STOP_OBSERVED', async () => {
          const nativeTurnId = matchingIdentifier(event.runId, context.runId);
          if (nativeTurnId === null) return;
          const tracked = turns.get(nativeTurnId);
          if (tracked === undefined) return;
          const nativeSessionId = matchingIdentifier(event.sessionKey, context.sessionKey);
          if (nativeSessionId === null || nativeSessionId !== tracked.nativeSessionId) {
            gap(
              environment,
              'ASSISTANT_STOP_OBSERVED',
              new Error('OpenClaw terminal hook is missing an exact session/run association'),
              'OPENCLAW_ASSISTANT_TURN_UNAVAILABLE',
            );
            return;
          }
          turns.delete(nativeTurnId);
          try {
            await bridge.finishRun(tracked.prepared, nativeSessionId, nativeTurnId, event);
          } catch (error) {
            gap(environment, 'ASSISTANT_STOP_OBSERVED', error, 'OPENCLAW_ASSISTANT_CAPTURE_FAILED');
          }
        }),
      );
      api.on('session_end', (event, context) =>
        enqueue('SESSION_ENDED', async () => {
          const nativeSessionId = matchingIdentifier(event.sessionKey, context.sessionKey);
          if (nativeSessionId === null) {
            gap(environment, 'SESSION_ENDED', new Error('OpenClaw session end has no exact sessionKey'), 'OPENCLAW_SESSION_ID_UNAVAILABLE');
            return;
          }
          for (const [runId, tracked] of turns) if (tracked.nativeSessionId === nativeSessionId) turns.delete(runId);
          const reason = typeof event.reason === 'string' && event.reason.length > 0 ? event.reason.slice(0, 256) : 'openclaw_session_end';
          try {
            await bridge.endSession(nativeSessionId, reason);
          } catch (error) {
            gap(environment, 'SESSION_ENDED', error, 'OPENCLAW_SESSION_END_FAILED');
          }
        }),
      );
    },
  };
}
