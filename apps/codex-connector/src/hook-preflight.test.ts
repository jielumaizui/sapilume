import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferCodexHookContent, parseCodexHookMetadata } from './codex-codec.js';
import {
  evaluateUserPrompt,
  HOOK_PAYLOAD_MAX_BYTES,
  type HookBridgeEnvironment,
  handleUserPromptEvent,
  RUN_CONTEXT_CONTROL_METADATA_MAX_CHARS,
  runContextControlMetadata,
  runHookMain,
} from './hook-main.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures');

const BINDING_CREDENTIAL = 'test-connector-bootstrap-credential-long';
const BINDING_SECRET = 'test-binding-secret-long-enough';

function closeServer(server: Server): Promise<void> {
  if (process.platform === 'win32' && !server?.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (process.platform === 'win32' && error !== undefined) reject(error);
      else resolve();
    });
    if (process.platform === 'win32') server.closeAllConnections();
  });
}

interface RecordedCall {
  path: string;
  body: unknown;
  bindingHeader?: string | undefined;
}

describe('evaluateUserPrompt (default-deny boundary, bridge side)', () => {
  let dir: string;
  let dataDir: string;
  let codexHome: string;
  let server: Server;
  let port: number;
  let calls: RecordedCall[];
  let preflightOutcome: string;
  let eventOutcome: string;
  let contextEligible: boolean;
  let contextFails: boolean;
  let contextOutcome: 'PREPARED' | 'EMPTY' | 'TIMEOUT';
  let eventFails: boolean;
  let handoffFails: boolean;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-preflight-bridge-'));
    dataDir = join(dir, 'data');
    codexHome = join(dir, 'codex-home');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'installation_id'), 'codex-installation-xyz\n');
    calls = [];
    preflightOutcome = 'DATA_USE_DENIED';
    eventOutcome = 'ACCEPTED';
    contextEligible = false;
    contextFails = false;
    contextOutcome = 'PREPARED';
    eventFails = false;
    handoffFails = false;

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
        calls.push({
          path: request.url ?? '',
          body,
          bindingHeader: request.headers['x-sapilume-agent-binding'] as string | undefined,
        });
        const isBootstrap = request.url === '/internal/v2/connector/bootstrap';
        const credHeader = request.headers['x-sapilume-connector-bootstrap'];
        if (isBootstrap && credHeader !== BINDING_CREDENTIAL) {
          response.writeHead(401).end(JSON.stringify({ error: { code: 'INVALID' } }));
          return;
        }
        if (request.url === '/internal/v2/connector/context/handoff') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify(
              handoffFails
                ? {}
                : {
                    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                    outcome: 'RECORDED',
                    handoff: (body as { handoff: string }).handoff,
                  },
            ),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/context') {
          if (contextFails) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ garbage: true }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          const hasPack = contextOutcome === 'PREPARED' || contextOutcome === 'EMPTY';
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: contextOutcome,
              contextText: contextOutcome === 'PREPARED' ? 'bounded synthetic context' : contextOutcome === 'EMPTY' ? '' : null,
              contextPackIdentity: hasPack ? 'pack-test-1' : null,
              runId: 'run-1',
              exposureId: 'exposure-1',
              explanationSummary: hasPack
                ? {
                    includedCount: contextOutcome === 'PREPARED' ? 1 : 0,
                    excludedCount: 0,
                    truncated: false,
                    reasonCodes: contextOutcome === 'PREPARED' ? ['INCLUDED_SCOPE_MATCH'] : [],
                  }
                : null,
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/events') {
          if (request.headers['x-sapilume-agent-binding'] !== BINDING_SECRET) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          if (eventFails) {
            response.end(JSON.stringify({ garbage: true }));
            return;
          }
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: eventOutcome,
              inboxId: 'inbox-1',
              stopCycle: null,
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/run-boundary') {
          const boundary = body as { boundary?: unknown };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'RECORDED',
              runId: 'run-1',
              state: boundary.boundary === 'TERMINAL' ? 'ENDED' : 'OPEN',
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/preflight') {
          if (request.headers['x-sapilume-agent-binding'] !== BINDING_SECRET) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: preflightOutcome,
              captureEligible: preflightOutcome === 'ELIGIBLE',
              contextEligible,
              captureGeneration: preflightOutcome === 'ELIGIBLE' ? 1 : null,
              contextGeneration: contextEligible ? 1 : null,
              deletionGeneration: 0,
              userAction: preflightOutcome === 'DATA_USE_DENIED' ? { zh: '未授权捕获', en: 'Capture not authorized' } : null,
            }),
          );
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
            outcome: 'CONNECTED',
            reasonCode: null,
            bindingKeychainAccount: 'binding-reg-1',
            sessionGeneration: 1,
            preference: 'enabled',
          }),
        );
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', rejectListen);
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
        bootstrapCredentialAccount: 'bootstrap-account-1',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-test.localhost:${port}/`,
        startedAtMs: Date.now(),
      }),
    );
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      const failures: unknown[] = [];
      try {
        await closeServer(server);
      } catch (error) {
        failures.push(error);
      }
      try {
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) throw new AggregateError(failures, 'hook preflight fixture cleanup failed');
      return;
    }
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  });

  function environment(): HookBridgeEnvironment {
    return {
      dataDir,
      codexHome,
      // Keep kickstart tests off the machine's real LaunchAgent / Task
      // Scheduler entry: a well-formed but never-registered service target.
      coreServiceDefinitionPath: process.platform === 'win32' ? '\\Sapilume.Core.HookPreflightTest.Missing' : join(dir, 'no-such-agent.plist'),
      credentialReader: (service, _account) => Promise.resolve(service.includes('agent-binding') ? BINDING_SECRET : BINDING_CREDENTIAL),
      hostProcessIdentityReader: () => ({
        pid: 300,
        startedAt: 'Wed Aug 6 05:20:00 2026',
      }),
      bridgeRequestId: 'bridge-request-test',
    };
  }

  async function runEntry(raw: string, failOutput = false) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let output = '';
    let diagnostic = '';
    stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    stderr.on('data', (chunk: Buffer) => {
      diagnostic += chunk.toString();
    });
    // The entry uses pipe operations only; these isolated streams deliberately have no terminal interface.
    const inputSpy = vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
    const outputSpy = vi.spyOn(process, 'stdout', 'get').mockReturnValue(stdout as unknown as typeof process.stdout);
    const errorSpy = vi.spyOn(process, 'stderr', 'get').mockReturnValue(stderr as unknown as typeof process.stderr);
    if (failOutput) stdout.destroy(new Error('synthetic output pipe closed'));
    try {
      const completed = runHookMain({ ...environment(), hostProcessIdentityReader: () => null });
      stdin.end(Buffer.from(raw));
      await completed;
      return { output, diagnostic };
    } finally {
      inputSpy.mockRestore();
      outputSpy.mockRestore();
      errorSpy.mockRestore();
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
    }
  }

  it.each(['PREPARED', 'TIMEOUT'] as const)('writes %s context through the entry and reports only delivered packs', async (outcome) => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    contextOutcome = outcome;
    const result = await runEntry(readFileSync(join(fixturesDir, 'user-prompt-submit.json'), 'utf8'));
    const metadata = '[Sapilume control] runId=run-1; baseExposureId=exposure-1; tool=request_run_context';
    expect(JSON.parse(result.output)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: outcome === 'PREPARED' ? `${metadata}\n\nbounded synthetic context` : metadata,
      },
    });
    expect(result.diagnostic).toBe('');
    const reports = calls.filter((call) => call.path.endsWith('/context/handoff'));
    expect(reports).toHaveLength(outcome === 'PREPARED' ? 1 : 0);
    if (outcome === 'PREPARED')
      expect(reports[0]).toMatchObject({
        bindingHeader: BINDING_SECRET,
        body: {
          handoff: 'REPORTED',
          runId: 'run-1',
          exposureId: 'exposure-1',
          nativeTurnId: promptEvent().turnId,
        },
      });
  });

  it.each([false, true])('reports output failure and preserves fail-open behavior (report failure: %s)', async (reportFails) => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    handoffFails = reportFails;
    const result = await runEntry(readFileSync(join(fixturesDir, 'user-prompt-submit.json'), 'utf8'), true);
    expect(result.output).toBe('');
    expect(result.diagnostic).toMatch(/destroyed|closed/);
    const reports = calls.filter((call) => call.path.endsWith('/context/handoff'));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.body).toMatchObject({ handoff: 'FAILED', runId: 'run-1', exposureId: 'exposure-1' });
    const gaps = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(gaps.includes('CONTEXT_HANDOFF')).toBe(reportFails);
    expect(gaps).not.toContain('bounded synthetic context');
  });

  it('keeps the delivered response and records a gap if its handoff report fails', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    handoffFails = true;
    const result = await runEntry(readFileSync(join(fixturesDir, 'user-prompt-submit.json'), 'utf8'));
    expect(JSON.parse(result.output).hookSpecificOutput.additionalContext).toContain('bounded synthetic context');
    expect(result.diagnostic).toBe('');
    const gaps = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(gaps).toContain('CONTEXT_HANDOFF');
    expect(gaps).not.toContain('bounded synthetic context');
  });

  it('surfaces denied-use guidance without sending content', async () => {
    const result = await runEntry(readFileSync(join(fixturesDir, 'user-prompt-submit.json'), 'utf8'));
    expect(JSON.parse(result.output)).toEqual({ systemMessage: '未授权捕获 / Capture not authorized' });
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/preflight']);
  });

  it.each(['invalid JSON', 'x'.repeat(HOOK_PAYLOAD_MAX_BYTES + 1)])('fails open before HTTP for rejected stdin (%#)', async (raw) => {
    const result = await runEntry(raw);
    expect(JSON.parse(result.output)).toEqual({});
    expect(result.diagnostic).toMatch(/invalid|bounded size/);
    expect(calls).toEqual([]);
  });

  function promptEvent(payload?: string) {
    const fixture = readFileSync(join(fixturesDir, 'user-prompt-submit.json'), 'utf8');
    const raw = payload === undefined ? fixture : JSON.stringify({ ...(JSON.parse(fixture) as object), prompt: payload });
    const event = parseCodexHookMetadata(raw);
    if (event.kind !== 'USER_PROMPT_SUBMITTED') {
      throw new Error('fixture mismatch');
    }
    return deferCodexHookContent(raw, event);
  }

  function stopEvent(payload: string | null) {
    const fixture = JSON.parse(readFileSync(join(fixturesDir, 'stop.json'), 'utf8')) as Record<string, unknown>;
    const raw = JSON.stringify({ ...fixture, last_assistant_message: payload });
    const event = parseCodexHookMetadata(raw);
    if (event.kind !== 'ASSISTANT_STOP_OBSERVED') {
      throw new Error('fixture mismatch');
    }
    return deferCodexHookContent(raw, event);
  }

  it('does not read or validate content when preflight denies both uses', async () => {
    const event = promptEvent();
    let reads = 0;
    await evaluateUserPrompt(
      {
        ...event,
        readPayload: () => {
          reads += 1;
          throw new Error('content must remain untouched');
        },
      },
      environment(),
    );

    expect(reads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/preflight']);
  });

  it('requires valid content after an eligible preflight', async () => {
    preflightOutcome = 'ELIGIBLE';
    const event = promptEvent();
    await expect(
      evaluateUserPrompt(
        {
          ...event,
          readPayload: () => {
            throw new Error('invalid deferred content');
          },
        },
        environment(),
      ),
    ).rejects.toThrow('invalid deferred content');
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
    ]);
  });

  it('asks the boundary with identity and hints only, never the prompt', async () => {
    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/preflight']);
    for (const call of calls) {
      expect(JSON.stringify(call.body)).not.toContain('Reply with exactly: ok');
    }
    const preflight = calls[1];
    expect(preflight?.body).toMatchObject({
      agentType: 'codex',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: promptEvent().turnId,
      cwdHint: '/tmp/sapilume-isolated/work',
    });
    expect(preflight?.bindingHeader).toBe(BINDING_SECRET);
  });

  it('writes a content-free GapMarker when an eligible event is not accepted', async () => {
    preflightOutcome = 'ELIGIBLE';
    eventOutcome = 'DISCARDED_DELETED_GENERATION';

    await expect(evaluateUserPrompt(promptEvent(), environment())).resolves.toMatchObject({
      decision: { outcome: 'ELIGIBLE' },
    });
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers.at(-1)).toMatchObject({
      eventKind: 'USER_PROMPT_SUBMITTED',
      errorCode: 'DISCARDED_DELETED_GENERATION',
    });
    expect(JSON.stringify(markers)).not.toContain('Reply with exactly: ok');
  });

  it('records a typed gap instead of silently dropping a missing Stop fragment', async () => {
    preflightOutcome = 'ELIGIBLE';

    await evaluateUserPrompt(stopEvent(null), environment());

    expect(calls.map((call) => call.path)).not.toContain('/internal/v2/connector/events');
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers.at(-1)).toMatchObject({
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      errorCode: 'ASSISTANT_FRAGMENT_MISSING',
    });
  });

  it('records the codec failure instead of silently dropping an empty eligible prompt', async () => {
    preflightOutcome = 'ELIGIBLE';

    await expect(handleUserPromptEvent(promptEvent(''), environment())).rejects.toMatchObject({
      code: 'CODEX_PAYLOAD_INVALID',
    });

    expect(calls.map((call) => call.path)).not.toContain('/internal/v2/connector/events');
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers.at(-1)).toMatchObject({
      eventKind: 'USER_PROMPT_SUBMITTED',
      errorCode: 'CODEX_PAYLOAD_INVALID',
    });
  });

  it('marks a gap and still sends capture when the context call fails', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    contextFails = true;

    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toContain('/internal/v2/connector/context');
    expect(paths).toContain('/internal/v2/connector/events');
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers.at(-1)).toMatchObject({ errorCode: 'CORE_RESPONSE_INVALID' });
  });

  it('calls the bounded context seam when context delivery is eligible', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;

    const result = await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toContain('/internal/v2/connector/context');
    expect(result?.contextText).toBe('bounded synthetic context');
    expect(result?.controlMetadata).toBe('[Sapilume control] runId=run-1; baseExposureId=exposure-1; tool=request_run_context');
    const contextCall = calls.find((call) => call.path === '/internal/v2/connector/context');
    expect(contextCall?.body).toMatchObject({
      nativeTurnId: promptEvent().turnId,
      taskText: 'Reply with exactly: ok',
      cwdHint: '/tmp/sapilume-isolated/work',
    });
  });

  it('keeps Run control metadata separate, bounded, and before the frozen Context body', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;

    const result = await handleUserPromptEvent(promptEvent(), environment());

    expect(result.contextText).toBe('[Sapilume control] runId=run-1; baseExposureId=exposure-1; tool=request_run_context\n\nbounded synthetic context');
    const metadata = runContextControlMetadata({ runId: 'run-1', exposureId: 'exposure-1' });
    expect(metadata).not.toContain('bounded synthetic context');
    expect([...(metadata ?? '')].length).toBeLessThanOrEqual(RUN_CONTEXT_CONTROL_METADATA_MAX_CHARS);
  });

  it('returns metadata-only Hook context when the Run attempt settles without injectable content', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    contextOutcome = 'TIMEOUT';

    const result = await handleUserPromptEvent(promptEvent(), environment());

    expect(result.contextText).toBe('[Sapilume control] runId=run-1; baseExposureId=exposure-1; tool=request_run_context');
    expect(result.contextHandoff).toBeNull();
  });

  it('does not manufacture Run control metadata without both Core-owned identities', () => {
    expect(runContextControlMetadata({ runId: null, exposureId: null })).toBeNull();
    expect(runContextControlMetadata({ runId: 'run-1', exposureId: null })).toBeNull();
  });

  it('keeps prepared Context injectable when the separately authorized capture transport fails', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    eventFails = true;

    const result = await evaluateUserPrompt(promptEvent(), environment());

    expect(result?.contextText).toBe('bounded synthetic context');
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('CORE_RESPONSE_INVALID');
  });

  it('sends the content event only after an eligible preflight', async () => {
    preflightOutcome = 'ELIGIBLE';
    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/events',
    ]);
    const event = calls[3];
    expect(event?.body).toMatchObject({
      agentType: 'codex',
      surfaceId: 'tui',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: promptEvent().turnId,
      payload: 'Reply with exactly: ok',
    });
    expect(event?.bindingHeader).toBe(BINDING_SECRET);
  });

  it('surfaces the bilingual user action when the boundary reports one', async () => {
    preflightOutcome = 'DATA_USE_DENIED';
    const result = await handleUserPromptEvent(promptEvent(), environment());
    expect(result.userAction).toBe('未授权捕获 / Capture not authorized');
  });

  it('returns null without a user action on plain denials', async () => {
    preflightOutcome = 'AGENT_DISABLED';
    const result = await handleUserPromptEvent(promptEvent(), environment());
    expect(result.userAction).toBeNull();
    expect(result.contextText).toBeNull();
  });

  it('writes a bounded content-free GapMarker when core cannot evaluate', { timeout: 15_000 }, async () => {
    await closeServer(server);
    // A dead port with a stale descriptor makes core unreachable; the
    // kickstart target intentionally does not exist.
    await expect(handleUserPromptEvent(promptEvent(), environment())).rejects.toThrow();

    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers.length).toBeGreaterThanOrEqual(1);
    const marker = markers.at(-1) as Record<string, unknown>;
    expect(marker['eventKind']).toBe('USER_PROMPT_SUBMITTED');
    // The missing-service code is platform-owned: launchd on macOS, Task
    // Scheduler on Windows (core-client.ts withDesktopCoreAvailability).
    expect(marker['errorCode']).toBe(process.platform === 'win32' ? 'CORE_WINDOWS_TASK_MISSING' : 'CORE_LAUNCH_AGENT_MISSING');
    expect(JSON.stringify(marker)).not.toContain('Reply with exactly: ok');
    expect(JSON.stringify(marker)).not.toContain(promptEvent().sessionId);

    if (process.platform !== 'win32') server = createServer(); // baseline placeholder for afterEach
  });
});
