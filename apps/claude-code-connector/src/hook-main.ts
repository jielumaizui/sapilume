import { randomUUID } from 'node:crypto';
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
import { assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  type AgentConnectorPreflightResponse,
  agentConnectorAcceptanceIsSuccessful,
  agentConnectorCapabilityFingerprint,
  agentConnectorContextForInjection,
} from '@sapilume/contracts/agent-connector-contract';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME, CLAUDE_CODE_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/claude-code-connector-extension-contract';
import {
  ClaudeCodePayloadInvalid,
  type DeferredClaudeCodeStop,
  type DeferredClaudeCodeUserPrompt,
  deferClaudeCodeStop,
  deferClaudeCodeUserPrompt,
  parseClaudeCodeHookMetadata,
} from './claude-code-codec.js';
import {
  ClaudeCodeTranscriptTurnUnavailable,
  resolveClaudeCodeStopAssistantText,
  resolveClaudeCodeStopIdentity,
  resolveClaudeCodeUserPromptTurn,
} from './claude-code-transcript-turn.js';

export const CLAUDE_CODE_HOOK_PAYLOAD_MAX_BYTES = AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES;

const EMPTY_HOOK_RESPONSE = '{}';
const CLAUDE_CODE_CONNECTOR_IDENTITY = {
  agentType: 'claude-code',
  surfaceId: 'tui',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'claude-code', surfaceId: 'tui' }),
} as const;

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
      ...CLAUDE_CODE_CONNECTOR_IDENTITY,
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

function readStdinBounded(maxBytes: number): Promise<string> {
  return new Promise((resolveRead, rejectRead) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    process.stdin.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        rejectRead(new Error('Hook payload exceeds its bounded size'));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => resolveRead(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', rejectRead);
  });
}

export interface ClaudeCodeHookBridgeEnvironment {
  readonly dataDir: string;
  readonly claudeDir: string;
  readonly coreServiceDefinitionPath?: string | undefined;
  readonly credentialReader?: CredentialReader | undefined;
  readonly bridgeRequestId: string;
}

export function defaultClaudeCodeHookBridgeEnvironment(): ClaudeCodeHookBridgeEnvironment {
  return {
    dataDir: process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir(),
    claudeDir: process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'),
    bridgeRequestId: randomUUID(),
  };
}

function recordGapMarker(environment: ClaudeCodeHookBridgeEnvironment, eventKind: string, errorCode: string): void {
  if (
    !appendAgentConnectorGapMarker(environment.dataDir, {
      agentType: CLAUDE_CODE_CONNECTOR_IDENTITY.agentType,
      source: 'claude-code-hook-bridge',
      eventKind,
      errorCode,
    })
  ) {
    process.stderr.write(`sapilume-claude-code hook: gap marker could not be persisted (${errorCode})\n`);
  }
}

function readClaudeCodeInstallationId(claudeDir: string): string {
  // The Hook installer is its sole writer and uses a root-anchored no-follow descriptor.
  try {
    const path = join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
    assertNonSymlinkDirectory(claudeDir);
    const value = readUtf8RegularFileNoFollow(path, 4 * 1024).content.trim();
    if (CLAUDE_CODE_INSTALLATION_ID_PATTERN.test(value)) return value;
    if (value.length > 0) {
      throw new CoreClientError('CLAUDE_CODE_INSTALLATION_IDENTITY_INVALID', 'Claude Code installation identity is invalid');
    }
  } catch (error) {
    if (error instanceof CoreClientError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new CoreClientError(
        'CLAUDE_CODE_INSTALLATION_IDENTITY_UNREADABLE',
        `Claude Code installation identity could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new CoreClientError('CLAUDE_CODE_INSTALLATION_IDENTITY_MISSING', 'Claude Code installation identity is unavailable');
}

async function withAvailableCore<T>(environment: ClaudeCodeHookBridgeEnvironment, operation: () => Promise<T>): Promise<T> {
  return withDesktopCoreAvailability(
    {
      dataDir: environment.dataDir,
      coreServiceDefinitionPath: environment.coreServiceDefinitionPath,
    },
    operation,
  );
}

async function connect(environment: ClaudeCodeHookBridgeEnvironment): Promise<AgentConnectorCoreClient> {
  return AgentConnectorCoreClient.connect({
    dataDir: environment.dataDir,
    credentialReader: environment.credentialReader ?? defaultCredentialReader(),
  });
}

async function bindingSecret(handshake: { readonly bindingKeychainAccount: string | null }, environment: ClaudeCodeHookBridgeEnvironment): Promise<string> {
  if (handshake.bindingKeychainAccount === null) {
    throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret account is missing');
  }
  const secret = await (environment.credentialReader ?? defaultCredentialReader())(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount);
  if (secret === null) {
    throw new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'the binding secret is missing from the secure store');
  }
  return secret;
}

export async function reportClaudeCodeSessionStart(event: { readonly sessionId: string }, environment: ClaudeCodeHookBridgeEnvironment): Promise<void> {
  const connectorInstallationId = readClaudeCodeInstallationId(environment.claudeDir);
  await withAvailableCore(environment, async () => {
    const client = await connect(environment);
    await client.bootstrap({
      ...CLAUDE_CODE_CONNECTOR_IDENTITY,
      connectorInstallationId,
      nativeSessionId: event.sessionId,
      lifecycleSource: 'STARTUP',
    });
  });
}

export async function reportClaudeCodeSessionEnd(
  event: { readonly sessionId: string; readonly reason: string },
  environment: ClaudeCodeHookBridgeEnvironment,
): Promise<void> {
  const connectorInstallationId = readClaudeCodeInstallationId(environment.claudeDir);
  await withAvailableCore(environment, async () => {
    const client = await connect(environment);
    await client.sessionEnded({
      ...CLAUDE_CODE_CONNECTOR_IDENTITY,
      connectorInstallationId,
      nativeSessionId: event.sessionId,
      reason: event.reason,
    });
  });
}

export async function reportClaudeCodeStop(event: DeferredClaudeCodeStop, environment: ClaudeCodeHookBridgeEnvironment): Promise<void> {
  const connectorInstallationId = readClaudeCodeInstallationId(environment.claudeDir);
  await withAvailableCore(environment, async () => {
    const client = await connect(environment);
    const handshake = await client.bootstrap({
      ...CLAUDE_CODE_CONNECTOR_IDENTITY,
      connectorInstallationId,
      nativeSessionId: event.sessionId,
      lifecycleSource: null,
    });
    if (handshake.outcome !== 'CONNECTED') return;
    const secret = await bindingSecret(handshake, environment);
    let native: ReturnType<typeof resolveClaudeCodeStopIdentity>;
    try {
      native = resolveClaudeCodeStopIdentity({
        claudeDir: environment.claudeDir,
        transcriptPath: event.transcriptPath,
        nativeSessionId: event.sessionId,
      });
    } catch (error) {
      recordGapMarker(environment, event.kind, error instanceof ClaudeCodeTranscriptTurnUnavailable ? error.code : 'CLAUDE_TRANSCRIPT_TURN_UNAVAILABLE');
      return;
    }
    const decision = await client.preflight(
      {
        ...CLAUDE_CODE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId: event.sessionId,
        eventKind: event.kind,
        nativeTurnId: native.nativeTurnId,
        cwdHint: event.cwd,
      },
      secret,
    );
    const boundary = event.stopHookActive ? 'CONTINUATION_REQUESTED' : 'TERMINAL';
    await client.observeRunBoundary(
      {
        ...CLAUDE_CODE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId: event.sessionId,
        nativeTurnId: native.nativeTurnId,
        eventId: runBoundaryEventId(boundary, event.sessionId, native.nativeTurnId),
        boundary,
        observedAtMs: Date.now(),
      },
      secret,
    );
    if (decision.captureEligible) {
      const assistantMessage = event.readAssistantMessage();
      const transcriptAssistantMessage = resolveClaudeCodeStopAssistantText({
        claudeDir: environment.claudeDir,
        transcriptPath: event.transcriptPath,
        nativeSessionId: event.sessionId,
        assistantUuid: native.assistantUuid,
      });
      if (assistantMessage !== transcriptAssistantMessage) {
        recordGapMarker(environment, event.kind, 'CLAUDE_ASSISTANT_TRANSCRIPT_MISMATCH');
      } else {
        const acceptance = await client.event(
          {
            schemaVersion: 2,
            ...CLAUDE_CODE_CONNECTOR_IDENTITY,
            connectorInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId: native.nativeTurnId,
            eventKind: event.kind,
            role: 'ASSISTANT',
            finality: event.stopHookActive ? 'CONTINUATION_REQUESTED' : 'TERMINAL',
            bridgeRequestId: environment.bridgeRequestId,
            cursor: null,
            gap: null,
            cwdHint: event.cwd,
            payload: assistantMessage,
            occurredAtMs: null,
            capturedAtMs: Date.now(),
          },
          secret,
        );
        if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) recordGapMarker(environment, event.kind, acceptance.outcome);
      }
    }
  });
}

/**
 * Content-free authorization happens before the Hook prompt or transcript are
 * parsed. A missing transcript turn is a visible gap, never a synthetic ID.
 */
export async function evaluateClaudeCodeUserPrompt(
  event: DeferredClaudeCodeUserPrompt,
  environment: ClaudeCodeHookBridgeEnvironment,
): Promise<{
  readonly decision: AgentConnectorPreflightResponse;
  readonly contextText: string | null;
  readonly contextHandoff: PreparedContextHandoff | null;
} | null> {
  const connectorInstallationId = readClaudeCodeInstallationId(environment.claudeDir);
  return withAvailableCore(environment, async () => {
    const client = await connect(environment);
    const handshake = await client.bootstrap({
      ...CLAUDE_CODE_CONNECTOR_IDENTITY,
      connectorInstallationId,
      nativeSessionId: event.sessionId,
      lifecycleSource: null,
    });
    if (handshake.outcome !== 'CONNECTED') return null;
    const secret = await bindingSecret(handshake, environment);
    const decision = await client.preflight(
      {
        ...CLAUDE_CODE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId: event.sessionId,
        eventKind: 'USER_PROMPT_SUBMITTED',
        nativeTurnId: null,
        cwdHint: event.cwd,
      },
      secret,
    );
    const needsContent = decision.captureEligible || decision.contextEligible;
    if (!needsContent) return { decision, contextText: null, contextHandoff: null };

    const prompt = event.readPrompt();
    let nativeTurnId: string;
    try {
      nativeTurnId = resolveClaudeCodeUserPromptTurn({
        claudeDir: environment.claudeDir,
        transcriptPath: event.transcriptPath,
        nativeSessionId: event.sessionId,
        prompt,
      });
    } catch (error) {
      recordGapMarker(environment, event.kind, error instanceof ClaudeCodeTranscriptTurnUnavailable ? error.code : 'CLAUDE_TRANSCRIPT_TURN_UNAVAILABLE');
      return { decision, contextText: null, contextHandoff: null };
    }

    await client.observeRunBoundary(
      {
        ...CLAUDE_CODE_CONNECTOR_IDENTITY,
        connectorInstallationId,
        nativeSessionId: event.sessionId,
        nativeTurnId,
        eventId: runBoundaryEventId('START', event.sessionId, nativeTurnId),
        boundary: 'START',
        observedAtMs: Date.now(),
      },
      secret,
    );

    let contextText: string | null = null;
    let contextHandoff: PreparedContextHandoff | null = null;
    if (decision.contextEligible) {
      try {
        const delivery = await client.deliverContext(
          {
            ...CLAUDE_CODE_CONNECTOR_IDENTITY,
            connectorInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId,
            taskText: prompt,
            cwdHint: event.cwd,
          },
          secret,
        );
        contextText = agentConnectorContextForInjection(delivery);
        if (contextText !== null && delivery.runId !== null && delivery.exposureId !== null) {
          contextHandoff = {
            client,
            bindingSecret: secret,
            connectorInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId,
            runId: delivery.runId,
            exposureId: delivery.exposureId,
          };
        }
      } catch (error) {
        recordGapMarker(environment, event.kind, error instanceof CoreClientError ? error.code : 'CONTEXT_DELIVERY_FAILED');
      }
    }
    if (decision.captureEligible) {
      try {
        const acceptance = await client.event(
          {
            schemaVersion: 2,
            ...CLAUDE_CODE_CONNECTOR_IDENTITY,
            connectorInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId,
            eventKind: 'USER_PROMPT_SUBMITTED',
            role: 'USER',
            finality: null,
            bridgeRequestId: environment.bridgeRequestId,
            cursor: null,
            gap: null,
            cwdHint: event.cwd,
            payload: prompt,
            occurredAtMs: null,
            capturedAtMs: Date.now(),
          },
          secret,
        );
        if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
          recordGapMarker(environment, event.kind, acceptance.outcome);
        }
      } catch (captureError) {
        recordGapMarker(environment, event.kind, captureError instanceof CoreClientError ? captureError.code : 'CAPTURE_DELIVERY_FAILED');
      }
    }
    return { decision, contextText, contextHandoff };
  });
}

async function evaluateClaudeCodeUserPromptWithGap(
  event: DeferredClaudeCodeUserPrompt,
  environment: ClaudeCodeHookBridgeEnvironment,
): Promise<{ readonly contextText: string | null; readonly contextHandoff: PreparedContextHandoff | null }> {
  try {
    const result = await evaluateClaudeCodeUserPrompt(event, environment);
    return { contextText: result?.contextText ?? null, contextHandoff: result?.contextHandoff ?? null };
  } catch (error) {
    recordGapMarker(
      environment,
      event.kind,
      error instanceof CoreClientError || error instanceof ClaudeCodePayloadInvalid ? error.code : 'BRIDGE_EVALUATION_FAILED',
    );
    throw error;
  }
}

export async function handleClaudeCodeUserPrompt(event: DeferredClaudeCodeUserPrompt, environment: ClaudeCodeHookBridgeEnvironment): Promise<string | null> {
  return (await evaluateClaudeCodeUserPromptWithGap(event, environment)).contextText;
}

/** Official Claude Code Hooks entry point. It always fails open on stdout. */
export async function runClaudeCodeHookMain(environment?: Partial<ClaudeCodeHookBridgeEnvironment>): Promise<void> {
  process.stdout.on('error', () => undefined);
  let raw: string;
  try {
    raw = await readStdinBounded(CLAUDE_CODE_HOOK_PAYLOAD_MAX_BYTES);
  } catch (error) {
    process.stderr.write(`sapilume-claude-code hook: ${(error as Error).message}\n`);
    process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
    return;
  }
  try {
    const metadata = parseClaudeCodeHookMetadata(raw);
    const resolved = { ...defaultClaudeCodeHookBridgeEnvironment(), ...environment };
    if (metadata.kind === 'SESSION_STARTED') {
      await reportClaudeCodeSessionStart(metadata, resolved);
    } else if (metadata.kind === 'SESSION_ENDED') {
      await reportClaudeCodeSessionEnd(metadata, resolved);
    } else if (metadata.kind === 'ASSISTANT_STOP_OBSERVED') {
      await reportClaudeCodeStop(deferClaudeCodeStop(raw, metadata), resolved);
    } else {
      const { contextText, contextHandoff } = await evaluateClaudeCodeUserPromptWithGap(deferClaudeCodeUserPrompt(raw, metadata), resolved);
      if (contextText !== null) {
        try {
          await writeHookResponse(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: contextText } }));
        } catch (error) {
          if (contextHandoff !== null) {
            try {
              await reportPreparedContextHandoff(contextHandoff, 'FAILED');
            } catch (reportError) {
              recordGapMarker(resolved, 'CONTEXT_HANDOFF', reportError instanceof CoreClientError ? reportError.code : 'CONTEXT_HANDOFF_REPORT_FAILED');
            }
          }
          throw error;
        }
        if (contextHandoff !== null) {
          try {
            await reportPreparedContextHandoff(contextHandoff, 'REPORTED');
          } catch (error) {
            recordGapMarker(resolved, 'CONTEXT_HANDOFF', error instanceof CoreClientError ? error.code : 'CONTEXT_HANDOFF_REPORT_FAILED');
          }
        }
        return;
      }
    }
  } catch (error) {
    process.stderr.write(`sapilume-claude-code hook: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
}
