import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/claude-code-connector-extension-contract';
import {
  evaluateClaudeCodeUserPrompt,
  handleClaudeCodeUserPrompt,
  reportClaudeCodeStop,
  reportClaudeCodeSessionEnd,
  reportClaudeCodeSessionStart,
  type ClaudeCodeHookBridgeEnvironment,
} from './hook-main.js';
import { deferClaudeCodeStop, deferClaudeCodeUserPrompt, parseClaudeCodeHookMetadata } from './claude-code-codec.js';

const BOOTSTRAP_CREDENTIAL = 'bootstrap-credential-long-enough';
const BINDING_SECRET = 'binding-secret-long-enough';

interface Call {
  readonly path: string;
  readonly body: unknown;
  readonly headers: Record<string, string | string[] | undefined>;
}

describe('Claude Code Hook bridge', () => {
  let root: string;
  let dataDir: string;
  let claudeDir: string;
  let transcriptPath: string;
  let server: Server | null;
  let calls: Call[];
  let preflightEligible: boolean;
  let contextEligible: boolean;
  let bootstrapOutcome: 'CONNECTED' | 'AGENT_DISABLED';
  let bindingKeychainAccount: string | null;
  let contextFails: boolean;
  let eventFails: boolean;
  let eventOutcome: 'ACCEPTED' | 'STALE_AGENT_SESSION';
  let port: number;

  async function closeServer(): Promise<void> {
    const owned = server;
    server = null;
    if (owned === null) return;
    if (!owned.listening) {
      owned.closeAllConnections();
      return;
    }
    const closed = new Promise<void>((resolve, reject) => {
      owned.close((error) => (error === undefined ? resolve() : reject(error)));
    });
    owned.closeAllConnections();
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          closeDeadline = setTimeout(() => reject(new Error('Claude hook fixture server did not close')), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(closeDeadline);
    }
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-claude-hook-bridge-'));
    server = null;
    try {
      dataDir = join(root, 'data');
      claudeDir = join(root, 'claude');
      transcriptPath = join(claudeDir, 'projects', 'project', 'session.jsonl');
      mkdirSync(join(claudeDir, 'projects', 'project'), { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME), 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d\n');
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: 'user',
          sessionId: 'session-1',
          uuid: 'native-turn-1',
          message: { content: 'private prompt' },
        })}\n`,
      );
      calls = [];
      preflightEligible = false;
      contextEligible = false;
      bootstrapOutcome = 'CONNECTED';
      bindingKeychainAccount = 'binding-account';
      contextFails = false;
      eventFails = false;
      eventOutcome = 'ACCEPTED';
      server = createServer((request, response) => {
        if (request.url === '/health/live') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
          return;
        }
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
          calls.push({ path: request.url ?? '', body, headers: request.headers });
          const path = request.url ?? '';
          const bootstrapPath = path === '/internal/v2/connector/bootstrap' || path === '/internal/v2/connector/session-ended';
          if (bootstrapPath && request.headers['x-sapilume-connector-bootstrap'] !== BOOTSTRAP_CREDENTIAL) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID' } }));
            return;
          }
          if (!bootstrapPath && request.headers['x-sapilume-agent-binding'] !== BINDING_SECRET) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
            return;
          }
          if (path === '/internal/v2/connector/context' && contextFails) {
            response.writeHead(503, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { code: 'CONTEXT_UNAVAILABLE' } }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          if (path === '/internal/v2/connector/preflight') {
            response.end(
              JSON.stringify({
                contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                outcome: preflightEligible || contextEligible ? 'ELIGIBLE' : 'DATA_USE_DENIED',
                captureEligible: preflightEligible,
                contextEligible,
                captureGeneration: preflightEligible ? 1 : null,
                contextGeneration: contextEligible ? 1 : null,
                deletionGeneration: 0,
                userAction: null,
              }),
            );
            return;
          }
          if (path === '/internal/v2/connector/context') {
            response.end(
              JSON.stringify({
                contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                outcome: 'PREPARED',
                contextText: 'frozen Claude context',
                contextPackIdentity: 'pack-1',
                runId: 'run-1',
                exposureId: 'exposure-1',
                explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: ['INCLUDED'] },
              }),
            );
            return;
          }
          if (path === '/internal/v2/connector/events') {
            if (eventFails) {
              response.end(JSON.stringify({ garbage: true }));
              return;
            }
            response.end(
              JSON.stringify({
                contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                outcome: eventOutcome,
                inboxId: eventOutcome === 'ACCEPTED' ? 'inbox-1' : null,
                stopCycle: null,
              }),
            );
            return;
          }
          if (path === '/internal/v2/connector/run-boundary') {
            response.end(
              JSON.stringify({
                contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                outcome: 'RECORDED',
                runId: 'run-1',
                state: 'OPEN',
              }),
            );
            return;
          }
          if (path === '/internal/v2/connector/session-ended') {
            response.end(JSON.stringify({ contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'ENDED' }));
            return;
          }
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: bootstrapOutcome,
              reasonCode: bootstrapOutcome === 'CONNECTED' ? null : 'AGENT_DISABLED',
              bindingKeychainAccount: bootstrapOutcome === 'CONNECTED' ? bindingKeychainAccount : null,
              sessionGeneration: bootstrapOutcome === 'CONNECTED' ? 1 : null,
              preference: bootstrapOutcome === 'CONNECTED' ? 'enabled' : 'disabled',
            }),
          );
        });
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        const owned = server!;
        const onError = (error: Error) => rejectListen(error);
        owned.once('error', onError);
        owned.listen(0, '127.0.0.1', () => {
          owned.off('error', onError);
          resolveListen();
        });
      });
      port = (server.address() as AddressInfo).port;
      writeFileSync(
        join(dataDir, 'control-center.runtime.json'),
        JSON.stringify({
          schemaVersion: 2,
          runtimeId: 'runtime-1',
          installationId: 'installation-1',
          bootstrapCredentialAccount: 'bootstrap-account',
          pid: process.pid,
          port,
          canonicalUrl: `http://sapilume-test.localhost:${port}/`,
          startedAtMs: Date.now(),
        }),
      );
    } catch (error) {
      const failures: unknown[] = [error];
      try {
        await closeServer();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      throw failures.length === 1 ? error : new AggregateError(failures, 'Claude hook fixture setup and cleanup failed');
    }
  });

  afterEach(async () => {
    const failures: unknown[] = [];
    try {
      await closeServer();
    } catch (error) {
      failures.push(error);
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Claude hook fixture cleanup failed');
  });

  function environment(
    credentialReader: ClaudeCodeHookBridgeEnvironment['credentialReader'] = (service) =>
      Promise.resolve(service.includes('agent-binding') ? BINDING_SECRET : BOOTSTRAP_CREDENTIAL),
  ): ClaudeCodeHookBridgeEnvironment {
    return {
      dataDir,
      claudeDir,
      coreServiceDefinitionPath: join(root, 'absent.plist'),
      credentialReader,
      bridgeRequestId: 'bridge-request-1',
    };
  }

  function userPrompt() {
    const raw = JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-1',
      transcript_path: transcriptPath,
      cwd: '/workspace',
      prompt: 'private prompt',
    });
    const metadata = parseClaudeCodeHookMetadata(raw);
    if (metadata.kind !== 'USER_PROMPT_SUBMITTED') throw new Error('fixture mismatch');
    return deferClaudeCodeUserPrompt(raw, metadata);
  }

  function stopEvent(stopHookActive = false, assistantMessage = 'private assistant response') {
    writeFileSync(
      transcriptPath,
      [
        { type: 'user', sessionId: 'session-1', uuid: 'native-turn-1', parentUuid: null, message: { content: 'private prompt' } },
        {
          type: 'assistant',
          sessionId: 'session-1',
          uuid: 'assistant-1',
          parentUuid: 'native-turn-1',
          message: { content: assistantMessage },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n',
    );
    const raw = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'session-1',
      transcript_path: transcriptPath,
      cwd: '/workspace',
      stop_hook_active: stopHookActive,
      last_assistant_message: assistantMessage,
    });
    const metadata = parseClaudeCodeHookMetadata(raw);
    if (metadata.kind !== 'ASSISTANT_STOP_OBSERVED') throw new Error('fixture mismatch');
    return deferClaudeCodeStop(raw, metadata);
  }

  it('does not decode prompt content while extracting routing metadata', () => {
    const raw = JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-1',
      transcript_path: transcriptPath,
      cwd: '/workspace',
      prompt: 'private prompt',
    });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const metadata = parseClaudeCodeHookMetadata(raw);
      expect(metadata).toMatchObject({ kind: 'USER_PROMPT_SUBMITTED', sessionId: 'session-1' });
      expect(parse.mock.calls.map(([value]) => String(value))).not.toContain('"private prompt"');

      expect(deferClaudeCodeUserPrompt(raw, metadata as Extract<typeof metadata, { kind: 'USER_PROMPT_SUBMITTED' }>).readPrompt()).toBe('private prompt');
      expect(parse.mock.calls.map(([value]) => String(value))).toContain('"private prompt"');
    } finally {
      parse.mockRestore();
    }
  });

  it('preflights with no prompt or fabricated turn identity when both uses are denied', async () => {
    const event = userPrompt();
    let reads = 0;
    await evaluateClaudeCodeUserPrompt(
      {
        ...event,
        readPrompt: () => {
          reads += 1;
          throw new Error('must not read');
        },
      },
      environment(),
    );

    expect(reads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/preflight']);
    expect(calls[1]?.body).toMatchObject({ agentType: 'claude-code', nativeTurnId: null, cwdHint: '/workspace' });
    expect(JSON.stringify(calls[1]?.body)).not.toContain('private prompt');
  });

  it('does not read prompt content when the Core reports the Agent disabled', async () => {
    bootstrapOutcome = 'AGENT_DISABLED';
    const event = userPrompt();
    let reads = 0;

    await expect(
      handleClaudeCodeUserPrompt(
        {
          ...event,
          readPrompt: () => {
            reads += 1;
            return 'must not read';
          },
        },
        environment(),
      ),
    ).resolves.toBeNull();

    expect(reads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap']);
  });

  it('records a typed gap when a connected binding has no secure secret', async () => {
    preflightEligible = true;
    const credentialReader: ClaudeCodeHookBridgeEnvironment['credentialReader'] = (service) =>
      Promise.resolve(service.includes('agent-binding') ? null : BOOTSTRAP_CREDENTIAL);

    await expect(handleClaudeCodeUserPrompt(userPrompt(), environment(credentialReader))).rejects.toMatchObject({
      code: 'AGENT_BINDING_SECRET_MISSING',
    });

    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap']);
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('AGENT_BINDING_SECRET_MISSING');
  });

  it('records a typed gap when a connected binding has no secure account reference', async () => {
    bindingKeychainAccount = null;

    await expect(handleClaudeCodeUserPrompt(userPrompt(), environment())).rejects.toMatchObject({
      code: 'AGENT_BINDING_SECRET_MISSING',
    });

    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap']);
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('AGENT_BINDING_SECRET_MISSING');
  });

  it('resolves the official transcript UUID only after eligibility, then delivers Context and captures the event', async () => {
    preflightEligible = true;
    contextEligible = true;

    const result = await evaluateClaudeCodeUserPrompt(userPrompt(), environment());

    expect(result?.contextText).toBe('frozen Claude context');
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
    ]);
    expect(calls[3]?.body).toMatchObject({ nativeTurnId: 'native-turn-1', taskText: 'private prompt' });
    expect(calls[4]?.body).toMatchObject({
      agentType: 'claude-code',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'private prompt',
    });
  });

  it('records a Context failure but still captures the eligible prompt', async () => {
    preflightEligible = true;
    contextEligible = true;
    contextFails = true;

    await expect(evaluateClaudeCodeUserPrompt(userPrompt(), environment())).resolves.toMatchObject({
      contextText: null,
    });

    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
    ]);
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).not.toContain('private prompt');
  });

  it('keeps prepared Context injectable when the separately authorized capture transport fails', async () => {
    preflightEligible = true;
    contextEligible = true;
    eventFails = true;

    await expect(evaluateClaudeCodeUserPrompt(userPrompt(), environment())).resolves.toMatchObject({
      contextText: 'frozen Claude context',
      contextHandoff: expect.objectContaining({ runId: 'run-1', exposureId: 'exposure-1' }),
    });
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('CORE_RESPONSE_INVALID');
  });

  it('records a rejected capture outcome instead of treating it as accepted', async () => {
    preflightEligible = true;
    eventOutcome = 'STALE_AGENT_SESSION';

    await evaluateClaudeCodeUserPrompt(userPrompt(), environment());

    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('STALE_AGENT_SESSION');
  });

  it('creates a content-free typed gap rather than sending Context or capture without a native transcript turn', async () => {
    preflightEligible = true;
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'user',
        sessionId: 'session-1',
        uuid: 'native-turn-1',
        message: { content: 'different prompt' },
      })}\n`,
    );

    await evaluateClaudeCodeUserPrompt(userPrompt(), environment());

    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/preflight']);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('CLAUDE_TRANSCRIPT_TURN_UNAVAILABLE');
    expect(markers).not.toContain('private prompt');
    expect(markers).not.toContain('session-1');
  });

  it('does not connect with an invalid installation identity and records that exact failure', async () => {
    writeFileSync(join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME), 'not-a-uuid\n');

    await expect(handleClaudeCodeUserPrompt(userPrompt(), environment())).rejects.toMatchObject({
      code: 'CLAUDE_CODE_INSTALLATION_IDENTITY_INVALID',
    });

    expect(calls).toEqual([]);
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('CLAUDE_CODE_INSTALLATION_IDENTITY_INVALID');
  });

  it('uses generic bootstrap and end routes for lifecycle without a second Claude protocol', async () => {
    await reportClaudeCodeSessionStart({ sessionId: 'session-1' }, environment());
    await reportClaudeCodeSessionEnd({ sessionId: 'session-1', reason: 'user_exit' }, environment());

    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/session-ended']);
    expect(calls[0]?.body).toMatchObject({ agentType: 'claude-code', lifecycleSource: 'STARTUP' });
    expect(calls[1]?.body).toMatchObject({
      agentType: 'claude-code',
      nativeSessionId: 'session-1',
      reason: 'user_exit',
    });
  });

  it('captures the exact Stop response and records the terminal boundary for its native user turn', async () => {
    preflightEligible = true;

    await reportClaudeCodeStop(stopEvent(), environment());

    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/events',
    ]);
    expect(calls[3]?.body).toMatchObject({
      nativeTurnId: 'native-turn-1',
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      finality: 'TERMINAL',
      payload: 'private assistant response',
    });
    expect(calls[2]?.body).toMatchObject({ nativeTurnId: 'native-turn-1', boundary: 'TERMINAL' });
  });

  it('records continuation without decoding or sending assistant content when capture is unavailable', async () => {
    const event = stopEvent(true);
    let reads = 0;

    await reportClaudeCodeStop(
      {
        ...event,
        readAssistantMessage: () => {
          reads += 1;
          throw new Error('must not read');
        },
      },
      environment(),
    );

    expect(reads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
    ]);
    expect(calls[2]?.body).toMatchObject({ nativeTurnId: 'native-turn-1', boundary: 'CONTINUATION_REQUESTED' });
  });
});
