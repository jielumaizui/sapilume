import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseCodexHookPayload, type CodexHookEvent } from './codex-codec.js';
import {
  CoreClient,
  defaultConnectorDataDir,
  defaultCoreMainPath,
  withCoreKickstart,
  type CredentialReader,
} from './core-client.js';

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
  readonly credentialReader?: CredentialReader;
}

export function defaultHookBridgeEnvironment(): HookBridgeEnvironment {
  return {
    dataDir: process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir(),
    codexHome: process.env['CODEX_HOME'] ?? join(homedir(), '.codex'),
    coreMainPath: defaultCoreMainPath(),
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
    throw new Error('codex installation identity is unavailable');
  }
  await withCoreKickstart(
    { dataDir: environment.dataDir, coreMainPath: environment.coreMainPath },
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
    if (
      event.kind === 'SESSION_STARTED' ||
      event.kind === 'SESSION_RESUMED' ||
      event.kind === 'SESSION_COMPACTED'
    ) {
      const env = { ...defaultHookBridgeEnvironment(), ...environment };
      await reportSessionStart(event, env);
    }
  } catch (error) {
    process.stderr.write(`sapilume-codex hook: ${(error as Error).message}\n`);
  }
  process.stdout.write(`${EMPTY_HOOK_RESPONSE}\n`);
}
