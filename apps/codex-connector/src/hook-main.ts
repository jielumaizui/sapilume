import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  type CredentialReader,
  contextHandoffReportId,
  defaultConnectorDataDir,
  defaultCredentialReader,
  runBoundaryEventId,
  withDesktopCoreAvailability,
} from '@sapilume/agent-connector-bridge/core-client';
import { appendAgentConnectorGapMarker } from '@sapilume/agent-connector-bridge/gap-diagnostics';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  type AgentConnectorPreflightResponse,
  agentConnectorAcceptanceIsSuccessful,
  agentConnectorCapabilityFingerprint,
  agentConnectorContextForInjection,
} from '@sapilume/contracts/agent-connector-contract';
import type { CodexHostProcessIdentity } from '@sapilume/contracts/codex-connector-extension-contract';
import { type CodexHookMetadata, CodexPayloadInvalid, type DeferredCodexContentHook, deferCodexHookContent, parseCodexHookMetadata } from './codex-codec.js';
import { CodexExtensionClient } from './codex-extension-client.js';
import { readCodexHostProcessIdentity } from './codex-host-process.js';

/**
 * Generous bound so a hostile or broken stdin cannot grow without limit;
 * real hook payloads are expected to be much smaller than this hard safety
 * ceiling.
 */
export const HOOK_PAYLOAD_MAX_BYTES = AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES;
export const RUN_CONTEXT_CONTROL_METADATA_MAX_CHARS = 256;

const EMPTY_HOOK_RESPONSE = '{}';
const CODEX_CONNECTOR_IDENTITY = {
  agentType: 'codex',
  surfaceId: 'tui',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
} as const;

function lifecycleSource(source: SessionStartEvent['source']): 'STARTUP' | 'RESUME' | 'CLEAR' | 'COMPACT' {
  return source.toUpperCase() as 'STARTUP' | 'RESUME' | 'CLEAR' | 'COMPACT';
}

function recordGapMarker(environment: HookBridgeEnvironment, eventKind: string, errorCode: string): void {
  if (
    !appendAgentConnectorGapMarker(environment.dataDir, {
      agentType: CODEX_CONNECTOR_IDENTITY.agentType,
      source: 'codex-hook-bridge',
      eventKind,
      errorCode,
    })
  ) {
    // The Hook remains fail-open, but a filesystem failure must not turn an
    // unrecorded event gap into silence. launchd/Codex retains stderr.
    process.stderr.write(`sapilume-codex hook: gap marker could not be persisted (${errorCode})\n`);
  }
}

function readStdinBounded(maxBytes: number): Promise<string> {
  return new Promise((resolveRead, rejectRead) => {
    const chunks: Buffer[] = [];
    let total = 0;
    process.stdin.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectRead(new Error('hook payload exceeds the bounded size'));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => resolveRead(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', rejectRead);
  });
}

export interface HookBridgeEnvironment {
  readonly dataDir: string;
  readonly codexHome: string;
  /** Test-only override of the Core-service definition; absent paths disable auto-start. */
  readonly coreServiceDefinitionPath?: string | undefined;
  readonly credentialReader?: CredentialReader;
  /** Content-free exact identity of the Codex process that owns this Hook. */
  readonly hostProcessIdentityReader: () => CodexHostProcessIdentity | null;
  /** One id per bridge process; internal retries reuse it (stop-cycle dedupe). */
  readonly bridgeRequestId: string;
}

export function runContextControlMetadata(input: { readonly runId: string | null; readonly exposureId: string | null }): string | null {
  if (input.runId === null || input.exposureId === null) return null;
  const metadata = `[Sapilume control] runId=${input.runId}; baseExposureId=${input.exposureId}; tool=request_run_context`;
  if ([...metadata].length > RUN_CONTEXT_CONTROL_METADATA_MAX_CHARS) {
    throw new CoreClientError('CONTEXT_CONTROL_METADATA_TOO_LARGE', 'Sapilume Run control metadata exceeded its hard limit');
  }
  return metadata;
}

function hookAdditionalContext(controlMetadata: string | null, contextText: string | null): string | null {
  return controlMetadata === null ? contextText : contextText === null ? controlMetadata : `${controlMetadata}\n\n${contextText}`;
}

export function defaultHookBridgeEnvironment(): HookBridgeEnvironment {
  return {
    dataDir: process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir(),
    codexHome: process.env['CODEX_HOME'] ?? join(homedir(), '.codex'),
    hostProcessIdentityReader: readCodexHostProcessIdentity,
    bridgeRequestId: randomUUID(),
  };
}

/** Codex's own installation identity anchors the LocalAgentBinding. */
export function readCodexInstallationId(codexHome: string): string | null {
  try {
    const value = readFileSync(join(codexHome, 'installation_id'), 'utf8').trim();
    return value.length > 0 ? value : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new CoreClientError(
      'CODEX_INSTALLATION_IDENTITY_UNREADABLE',
      `codex installation identity could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type SessionStartEvent = Extract<CodexHookMetadata, { kind: 'SESSION_STARTED' | 'SESSION_RESUMED' | 'SESSION_COMPACTED' }>;

type SessionEndEvent = Pick<Extract<CodexHookMetadata, { kind: 'SESSION_ENDED' }>, 'sessionId' | 'reason'>;

interface PreparedContextHandoff {
  readonly client: AgentConnectorCoreClient;
  readonly bindingSecret: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly runId: string;
  readonly exposureId: string;
}

async function writeHookResponse(payload: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${payload}\n`, (error) => (error ? reject(error) : resolve()));
  });
}

async function reportPreparedContextHandoff(handoff: PreparedContextHandoff, outcome: 'REPORTED' | 'FAILED'): Promise<void> {
  await handoff.client.reportContextHandoff(
    {
      ...CODEX_CONNECTOR_IDENTITY,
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
}

/**
 * Reports a SessionStart lifecycle event to core through the content-free
 * bootstrap handshake. Establishes/repairs the binding and the current
 * AgentSession generation. Throws typed errors; the caller fails open.
 */
export async function reportSessionStart(event: SessionStartEvent, environment: HookBridgeEnvironment): Promise<string | null> {
  const codexInstallationId = readCodexInstallationId(environment.codexHome);
  if (codexInstallationId === null) {
    throw new CoreClientError('CODEX_INSTALLATION_IDENTITY_MISSING', 'codex installation identity is unavailable');
  }
  return withDesktopCoreAvailability(
    {
      dataDir: environment.dataDir,
      coreServiceDefinitionPath: environment.coreServiceDefinitionPath,
    },
    async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader ?? defaultCredentialReader(),
      });
      await client.bootstrap({
        ...CODEX_CONNECTOR_IDENTITY,
        connectorInstallationId: codexInstallationId,
        nativeSessionId: event.sessionId,
        lifecycleSource: lifecycleSource(event.source),
      });
      return null;
    },
  );
}

/** Reports SessionEnd without opening a replacement AgentSession generation. */
export async function reportSessionEnd(event: SessionEndEvent, environment: HookBridgeEnvironment): Promise<void> {
  const codexInstallationId = readCodexInstallationId(environment.codexHome);
  if (codexInstallationId === null) {
    throw new CoreClientError('CODEX_INSTALLATION_IDENTITY_MISSING', 'codex installation identity is unavailable');
  }
  await withDesktopCoreAvailability(
    {
      dataDir: environment.dataDir,
      coreServiceDefinitionPath: environment.coreServiceDefinitionPath,
    },
    async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader ?? defaultCredentialReader(),
      });
      await client.sessionEnded({
        ...CODEX_CONNECTOR_IDENTITY,
        connectorInstallationId: codexInstallationId,
        nativeSessionId: event.sessionId,
        reason: event.reason,
      });
    },
  );
}

/** Registers a content-free Core-owned fallback for surfaces missing SessionEnd. */
async function reportSessionEndWatch(
  event: { readonly sessionId: string },
  hostProcess: CodexHostProcessIdentity,
  environment: HookBridgeEnvironment,
): Promise<void> {
  const codexInstallationId = readCodexInstallationId(environment.codexHome);
  if (codexInstallationId === null) {
    throw new CoreClientError('CODEX_INSTALLATION_IDENTITY_MISSING', 'codex installation identity is unavailable');
  }
  await withDesktopCoreAvailability(
    {
      dataDir: environment.dataDir,
      coreServiceDefinitionPath: environment.coreServiceDefinitionPath,
    },
    async () => {
      const client = await CodexExtensionClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader,
      });
      await client.watchSessionEnd({
        connectorInstallationId: codexInstallationId,
        nativeSessionId: event.sessionId,
        hostProcess,
      });
    },
  );
}

/**
 * A non-terminal Hook registers only the exact Codex host process. Starting
 * at SessionStart also closes exec sessions that fail before their first
 * Stop. Stop itself is not terminal because another Stop hook may request a
 * continuation. A real SessionEnd remains authoritative; otherwise Core ends
 * the session after that PID + immutable start marker disappears.
 */
export async function watchSessionEndForObservation(event: { readonly sessionId: string }, environment: HookBridgeEnvironment): Promise<boolean> {
  const hostProcess = environment.hostProcessIdentityReader();
  if (hostProcess === null) {
    recordGapMarker(environment, 'SESSION_END_WATCH', 'CODEX_HOST_PROCESS_IDENTITY_UNAVAILABLE');
    return false;
  }
  try {
    await reportSessionEndWatch(event, hostProcess, environment);
    return true;
  } catch (error) {
    recordGapMarker(environment, 'SESSION_END_WATCH', error instanceof CoreClientError ? error.code : 'SESSION_END_WATCH_FAILED');
    return false;
  }
}

/**
 * Evaluates a user prompt against the boundary; on failure records a bounded,
 * content-free GapMarker and rethrows so the bridge fails open.
 */
export async function handleUserPromptEvent(
  event: DeferredCodexContentHook,
  environment: HookBridgeEnvironment,
): Promise<{ userAction: string | null; contextText: string | null; contextHandoff: PreparedContextHandoff | null }> {
  try {
    const result = await evaluateUserPrompt(event, environment);
    // When the outcome needs a user action, surface the core-provided
    // bilingual text through the Hook's systemMessage channel.
    const action = result?.decision.userAction ?? null;
    return {
      userAction: action === null ? null : `${action.zh} / ${action.en}`,
      contextText: hookAdditionalContext(result?.controlMetadata ?? null, result?.contextText ?? null),
      contextHandoff: result?.contextHandoff ?? null,
    };
  } catch (error) {
    recordGapMarker(
      environment,
      event.kind,
      error instanceof CoreClientError || error instanceof CodexPayloadInvalid ? error.code : 'BRIDGE_EVALUATION_FAILED',
    );
    throw error;
  }
}

/**
 * The bridge-side default-deny boundary. The prompt stays in
 * this process's short-lived memory: the bridge reconciles the binding and
 * asks the content-free preflight before content is validated or extracted.
 * A denied or failed evaluation leaves nothing behind.
 */
export async function evaluateUserPrompt(
  event: DeferredCodexContentHook,
  environment: HookBridgeEnvironment,
): Promise<{
  decision: AgentConnectorPreflightResponse;
  contextText: string | null;
  controlMetadata: string | null;
  contextHandoff: PreparedContextHandoff | null;
} | null> {
  const codexInstallationId = readCodexInstallationId(environment.codexHome);
  if (codexInstallationId === null) {
    throw new CoreClientError('CODEX_INSTALLATION_IDENTITY_MISSING', 'codex installation identity is unavailable');
  }
  return withDesktopCoreAvailability(
    {
      dataDir: environment.dataDir,
      coreServiceDefinitionPath: environment.coreServiceDefinitionPath,
    },
    async () => {
      const client = await AgentConnectorCoreClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader ?? defaultCredentialReader(),
      });
      const handshake = await client.bootstrap({
        ...CODEX_CONNECTOR_IDENTITY,
        connectorInstallationId: codexInstallationId,
        nativeSessionId: event.sessionId,
        lifecycleSource: null,
      });
      if (handshake.outcome !== 'CONNECTED' || handshake.bindingKeychainAccount === null) {
        return null;
      }
      let contextText: string | null = null;
      let controlMetadata: string | null = null;
      let contextHandoff: PreparedContextHandoff | null = null;
      const credentialReader = environment.credentialReader ?? defaultCredentialReader();
      const bindingSecret = await credentialReader(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount);
      if (bindingSecret === null) {
        throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret is missing from the secure store');
      }
      const decision = await client.preflight(
        {
          ...CODEX_CONNECTOR_IDENTITY,
          connectorInstallationId: codexInstallationId,
          nativeSessionId: event.sessionId,
          eventKind: event.kind,
          nativeTurnId: event.turnId,
          cwdHint: event.cwd,
        },
        bindingSecret,
      );
      if (event.kind === 'USER_PROMPT_SUBMITTED' && (decision.captureEligible || decision.contextEligible)) {
        await client.observeRunBoundary(
          {
            ...CODEX_CONNECTOR_IDENTITY,
            connectorInstallationId: codexInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId: event.turnId,
            eventId: runBoundaryEventId('START', event.sessionId, event.turnId),
            boundary: 'START',
            observedAtMs: Date.now(),
          },
          bindingSecret,
        );
      }
      // This is the only content extraction point. Denied exchanges never
      // validate or materialize the prompt/assistant body in application code.
      const needsPayload = decision.captureEligible || (decision.contextEligible && event.kind === 'USER_PROMPT_SUBMITTED');
      const payload = needsPayload ? event.readPayload() : null;
      if (decision.captureEligible && event.kind === 'ASSISTANT_STOP_OBSERVED' && (payload === null || payload.length === 0)) {
        // A missing Stop fragment is an observed gap in an otherwise eligible
        // turn. It must not be fabricated as an empty assistant observation
        // or silently treated as though no Hook ran.
        recordGapMarker(environment, event.kind, 'ASSISTANT_FRAGMENT_MISSING');
      }
      // Context delivery is a separate data use from capture and only runs
      // for a new user prompt. Failures degrade fail-open.
      if (decision.contextEligible && event.kind === 'USER_PROMPT_SUBMITTED') {
        try {
          const delivery = await client.deliverContext(
            {
              ...CODEX_CONNECTOR_IDENTITY,
              connectorInstallationId: codexInstallationId,
              nativeSessionId: event.sessionId,
              nativeTurnId: event.turnId,
              taskText: payload as string,
              cwdHint: event.cwd,
            },
            bindingSecret,
          );
          contextText = agentConnectorContextForInjection(delivery);
          controlMetadata = runContextControlMetadata(delivery);
          if (contextText !== null && delivery.runId !== null && delivery.exposureId !== null) {
            contextHandoff = {
              client,
              bindingSecret,
              connectorInstallationId: codexInstallationId,
              nativeSessionId: event.sessionId,
              nativeTurnId: event.turnId,
              runId: delivery.runId,
              exposureId: delivery.exposureId,
            };
          }
        } catch (deliveryError) {
          recordGapMarker(environment, event.kind, deliveryError instanceof CoreClientError ? deliveryError.code : 'CONTEXT_DELIVERY_TIMEOUT');
        }
      }

      // Only an eligible event with real content crosses to the core; the
      // acceptance path re-checks everything and durably accepts it.
      if (decision.captureEligible && payload !== null && payload.length > 0) {
        try {
          const acceptance = await client.event(
            {
              schemaVersion: 2,
              nativeEvent: null,
              ...CODEX_CONNECTOR_IDENTITY,
              connectorInstallationId: codexInstallationId,
              nativeSessionId: event.sessionId,
              nativeTurnId: event.turnId,
              eventKind: event.kind,
              role: event.kind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'ASSISTANT',
              finality: event.kind === 'ASSISTANT_STOP_OBSERVED' ? (event.stopHookActive ? 'CONTINUATION_REQUESTED' : 'TERMINAL') : null,
              bridgeRequestId: environment.bridgeRequestId,
              cursor: null,
              gap: null,
              cwdHint: event.cwd,
              payload,
              occurredAtMs: null,
              capturedAtMs: Date.now(),
            },
            bindingSecret,
          );
          // A non-acceptance after an eligible preflight is a visible gap, not
          // a silent loss (marker stays content-free).
          if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
            recordGapMarker(environment, event.kind, acceptance.outcome);
          }
        } catch (captureError) {
          recordGapMarker(environment, event.kind, captureError instanceof CoreClientError ? captureError.code : 'CAPTURE_DELIVERY_FAILED');
        }
      }
      if (event.kind === 'ASSISTANT_STOP_OBSERVED') {
        const boundary = event.stopHookActive ? 'CONTINUATION_REQUESTED' : 'TERMINAL';
        await client.observeRunBoundary(
          {
            ...CODEX_CONNECTOR_IDENTITY,
            connectorInstallationId: codexInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId: event.turnId,
            eventId: runBoundaryEventId(boundary, event.sessionId, event.turnId),
            boundary,
            observedAtMs: Date.now(),
          },
          bindingSecret,
        );
      }
      return { decision, contextText, controlMetadata, contextHandoff };
    },
  );
}

/**
 * The stateless Hook bridge: parse and validate the Codex payload, report
 * lifecycle events through the bootstrap handshake, evaluates permissions,
 * exchanges eligible content, and answers the hook contract.
 *
 * Fail-open discipline: stdout only ever carries the hook response, the
 * process always exits 0 (a non-zero exit would block prompts or force
 * continuations), and diagnostics go to stderr only.
 */
export async function runHookMain(environment?: Partial<HookBridgeEnvironment>): Promise<void> {
  // If Codex goes away (timeout/kill), writing the response raises EPIPE;
  // the bridge must still exit 0 so Codex is never blocked by us.
  process.stdout.on('error', () => undefined);
  let raw: string;
  try {
    raw = await readStdinBounded(HOOK_PAYLOAD_MAX_BYTES);
  } catch (error) {
    process.stderr.write(`sapilume-codex hook: ${(error as Error).message}\n`);
    process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
    return;
  }
  try {
    const event = parseCodexHookMetadata(raw);
    const env = { ...defaultHookBridgeEnvironment(), ...environment };
    if (event.kind === 'SESSION_STARTED' || event.kind === 'SESSION_RESUMED' || event.kind === 'SESSION_COMPACTED') {
      let contextText: string | null;
      try {
        contextText = await reportSessionStart(event, env);
      } finally {
        await watchSessionEndForObservation(event, env);
      }
      if (contextText !== null && event.kind === 'SESSION_COMPACTED') {
        process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: contextText } })}\n`);
        return;
      }
    } else if (event.kind === 'SESSION_ENDED') {
      await reportSessionEnd(event, env);
    } else if (event.kind === 'USER_PROMPT_SUBMITTED' || event.kind === 'ASSISTANT_STOP_OBSERVED') {
      const deferredEvent = deferCodexHookContent(raw, event);
      let result: Awaited<ReturnType<typeof handleUserPromptEvent>>;
      try {
        result = await handleUserPromptEvent(deferredEvent, env);
      } finally {
        await watchSessionEndForObservation(deferredEvent, env);
      }
      const { userAction, contextText, contextHandoff } = result;
      if (contextText !== null && event.kind === 'USER_PROMPT_SUBMITTED') {
        // A created Run/Exposure always returns its bounded control metadata;
        // PREPARED additionally carries the frozen Context Pack body.
        try {
          await writeHookResponse(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: contextText } }));
        } catch (error) {
          if (contextHandoff !== null) {
            try {
              await reportPreparedContextHandoff(contextHandoff, 'FAILED');
            } catch (reportError) {
              recordGapMarker(env, 'CONTEXT_HANDOFF', reportError instanceof CoreClientError ? reportError.code : 'CONTEXT_HANDOFF_REPORT_FAILED');
            }
          }
          throw error;
        }
        if (contextHandoff !== null) {
          try {
            await reportPreparedContextHandoff(contextHandoff, 'REPORTED');
          } catch (error) {
            recordGapMarker(env, 'CONTEXT_HANDOFF', error instanceof CoreClientError ? error.code : 'CONTEXT_HANDOFF_REPORT_FAILED');
          }
        }
        return;
      }
      if (userAction !== null) {
        process.stdout.write(`${JSON.stringify({ systemMessage: userAction })}\n`);
        return;
      }
    }
  } catch (error) {
    process.stderr.write(`sapilume-codex hook: ${(error as Error).message}\n`);
  }
  process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
}
