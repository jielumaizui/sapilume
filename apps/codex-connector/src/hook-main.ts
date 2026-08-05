import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  type ExchangePreflightResponse,
} from '@sapilume/contracts/connector-contract';
import { CORE_LAUNCH_AGENT_LABEL } from '@sapilume/contracts/runtime-descriptor';
import { parseCodexHookPayload, type CodexHookEvent } from './codex-codec.js';
import {
  CoreClient,
  CoreClientError,
  defaultConnectorDataDir,
  defaultCoreMainPath,
  readKeychainCredential,
  withCoreKickstart,
  type CredentialReader,
} from './core-client.js';
import { appendGapMarker } from './diagnostics.js';

/**
 * Generous bound so a hostile or broken stdin cannot grow without limit;
 * real hook payloads are a few KiB. Frozen after F0-12 measurement.
 */
export const HOOK_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024;

const EMPTY_HOOK_RESPONSE = '{}';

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
  readonly coreMainPath: string;
  /** The installed LaunchAgent plist used for kickstart; absent paths force the bare-spawn fallback. */
  readonly launchAgentPlistPath?: string | undefined;
  readonly credentialReader?: CredentialReader;
  /** One id per bridge process; internal retries reuse it (stop-cycle dedupe). */
  readonly bridgeRequestId: string;
}

export function defaultHookBridgeEnvironment(): HookBridgeEnvironment {
  return {
    dataDir: process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir(),
    codexHome: process.env['CODEX_HOME'] ?? join(homedir(), '.codex'),
    coreMainPath: defaultCoreMainPath(),
    launchAgentPlistPath: join(
      homedir(),
      'Library',
      'LaunchAgents',
      `${CORE_LAUNCH_AGENT_LABEL}.plist`,
    ),
    bridgeRequestId: randomUUID(),
  };
}

/** Codex's own installation identity anchors the LocalAgentBinding. */
export function readCodexInstallationId(codexHome: string): string | null {
  try {
    const value = readFileSync(join(codexHome, 'installation_id'), 'utf8').trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}


type SessionStartEvent = Extract<
  CodexHookEvent,
  { kind: 'SESSION_STARTED' | 'SESSION_RESUMED' | 'SESSION_COMPACTED' }
>;

type ContentHookEvent = Extract<
  CodexHookEvent,
  { kind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' }
>;

/**
 * Reports a SessionStart lifecycle event to core through the content-free
 * bootstrap handshake. Establishes/repairs the binding and the current
 * AgentSession generation. Throws typed errors; the caller fails open.
 */
export async function reportSessionStart(
  event: SessionStartEvent,
  environment: HookBridgeEnvironment,
): Promise<void> {
  const codexInstallationId = readCodexInstallationId(environment.codexHome);
  if (codexInstallationId === null) {
    throw new CoreClientError(
      'CODEX_INSTALLATION_IDENTITY_MISSING',
      'codex installation identity is unavailable',
    );
  }
  await withCoreKickstart(
    {
      dataDir: environment.dataDir,
      coreMainPath: environment.coreMainPath,
      launchAgentPlistPath: environment.launchAgentPlistPath,
    },
    async () => {
      const client = await CoreClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader,
      });
      await client.bootstrapHandshake({
        agentType: 'codex',
        codexInstallationId,
        nativeSessionId: event.sessionId,
        sessionStartSource: event.source,
      });
    },
  );
}

/**
 * Evaluates a user prompt against the boundary; on failure records a bounded,
 * content-free GapMarker and rethrows so the bridge fails open.
 */
export async function handleUserPromptEvent(
  event: ContentHookEvent,
  environment: HookBridgeEnvironment,
): Promise<{ userAction: string | null; contextText: string | null }> {
  try {
    const result = await evaluateUserPrompt(event, environment);
    // When the outcome needs a user action, surface the core-provided
    // bilingual text through the Hook's systemMessage channel.
    const action = result?.decision.userAction ?? null;
    return {
      userAction: action === null ? null : `${action.zh} / ${action.en}`,
      contextText: result?.contextText ?? null,
    };
  } catch (error) {
    appendGapMarker(environment.dataDir, {
      eventKind: event.kind,
      errorCode: error instanceof CoreClientError ? error.code : 'BRIDGE_EVALUATION_FAILED',
    });
    throw error;
  }
}

/**
 * The F0-06 default-deny boundary on the bridge side. The prompt stays in
 * this process's short-lived memory: the bridge reconciles the binding and
 * asks the content-free preflight before anything is extracted, normalized,
 * hashed or persisted. The decision is only consumed by later slices; a
 * denied or failed evaluation leaves nothing behind.
 */
export async function evaluateUserPrompt(
  event: ContentHookEvent,
  environment: HookBridgeEnvironment,
): Promise<{ decision: ExchangePreflightResponse; contextText: string | null } | null> {
  const codexInstallationId = readCodexInstallationId(environment.codexHome);
  if (codexInstallationId === null) {
    throw new CoreClientError(
      'CODEX_INSTALLATION_IDENTITY_MISSING',
      'codex installation identity is unavailable',
    );
  }
  const payload =
    event.kind === 'USER_PROMPT_SUBMITTED' ? event.prompt : event.lastAssistantMessage;
  return withCoreKickstart(
    {
      dataDir: environment.dataDir,
      coreMainPath: environment.coreMainPath,
      launchAgentPlistPath: environment.launchAgentPlistPath,
    },
    async () => {
      const client = await CoreClient.connect({
        dataDir: environment.dataDir,
        credentialReader: environment.credentialReader,
      });
      const handshake = await client.bootstrapHandshake({
        agentType: 'codex',
        codexInstallationId,
        nativeSessionId: event.sessionId,
        sessionStartSource: null,
      });
      if (handshake.outcome !== 'CONNECTED' || handshake.bindingKeychainAccount === null) {
        return null;
      }
      let contextText: string | null = null;
      const credentialReader = environment.credentialReader ?? readKeychainCredential;
      const bindingSecret = await credentialReader(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        handshake.bindingKeychainAccount,
      );
      if (bindingSecret === null) {
        throw new CoreClientError(
          'AGENT_BINDING_SECRET_MISSING',
          'the binding secret is missing from the secure store',
        );
      }
      const decision = await client.exchangePreflight(
        {
          agentType: 'codex',
          codexInstallationId,
          nativeSessionId: event.sessionId,
          eventKind: event.kind,
          nativeTurnId: event.turnId,
          projectHint: { cwd: event.cwd },
        },
        bindingSecret,
      );
      // Context delivery is a separate data use from capture and only runs
      // for a new user prompt. The F0 seam always returns an empty pack;
      // failures degrade fail-open.
      if (decision.contextEligible && event.kind === 'USER_PROMPT_SUBMITTED') {
        try {
          const delivery = await client.contextDelivery(
            {
              agentType: 'codex',
              codexInstallationId,
              nativeSessionId: event.sessionId,
              nativeTurnId: event.turnId,
              projectHint: { cwd: event.cwd },
            },
            bindingSecret,
          );
          contextText = delivery.contextText;
        } catch (deliveryError) {
          appendGapMarker(environment.dataDir, {
            eventKind: event.kind,
            errorCode:
              deliveryError instanceof CoreClientError
                ? deliveryError.code
                : 'CONTEXT_DELIVERY_TIMEOUT',
          });
        }
      }

      // Only an eligible event with real content crosses to the core; the
      // acceptance path re-checks everything and durably accepts it.
      if (decision.captureEligible && payload !== null && payload.length > 0) {
        const acceptance = await client.exchangeEvent(
          {
            schemaVersion: 1,
            connectorType: 'codex',
            codexInstallationId,
            nativeSessionId: event.sessionId,
            nativeTurnId: event.turnId,
            eventKind: event.kind,
            bridgeRequestId: environment.bridgeRequestId,
            stopHookActive: event.kind === 'ASSISTANT_STOP_OBSERVED' ? event.stopHookActive : null,
            projectHint: { cwd: event.cwd },
            payload,
            occurredAtMs: null,
            capturedAtMs: Date.now(),
          },
          bindingSecret,
        );
        // A non-acceptance after an eligible preflight is a visible gap, not
        // a silent loss (marker stays content-free).
        if (acceptance.outcome !== 'ACCEPTED' && acceptance.outcome !== 'NO_CHANGE_IDEMPOTENT') {
          appendGapMarker(environment.dataDir, {
            eventKind: event.kind,
            errorCode: acceptance.outcome,
          });
        }
      }
      return { decision, contextText };
    },
  );
}

/**
 * The stateless Hook bridge: parse and validate the Codex payload, report
 * lifecycle events through the bootstrap handshake (F0-05), then answer the
 * hook contract. Content events are validated but not yet exchanged — that
 * path arrives with F0-06/F0-07 against real permissions.
 *
 * Fail-open discipline: stdout only ever carries the hook response, the
 * process always exits 0 (a non-zero exit would block prompts or force
 * continuations), and diagnostics go to stderr only.
 */
export async function runHookMain(
  environment?: Partial<HookBridgeEnvironment>,
): Promise<void> {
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
    const event = parseCodexHookPayload(raw);
    const env = { ...defaultHookBridgeEnvironment(), ...environment };
    if (
      event.kind === 'SESSION_STARTED' ||
      event.kind === 'SESSION_RESUMED' ||
      event.kind === 'SESSION_COMPACTED'
    ) {
      await reportSessionStart(event, env);
    } else if (event.kind === 'USER_PROMPT_SUBMITTED' || event.kind === 'ASSISTANT_STOP_OBSERVED') {
      const { userAction, contextText } = await handleUserPromptEvent(event, env);
      if (contextText !== null && event.kind === 'USER_PROMPT_SUBMITTED') {
        // The F0 seam always answers null; F1 packs real content here.
        process.stdout.write(
          `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: contextText } })}\n`,
        );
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
