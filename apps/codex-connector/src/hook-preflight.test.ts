import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import { appendGapMarker } from './diagnostics.js';
import { evaluateUserPrompt, handleUserPromptEvent, type HookBridgeEnvironment } from './hook-main.js';
import { parseCodexHookPayload } from './codex-codec.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures');

const BINDING_CREDENTIAL = 'test-connector-bootstrap-credential-long';
const BINDING_SECRET = 'test-binding-secret-long-enough';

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

    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        calls.push({
          path: request.url ?? '',
          body,
          bindingHeader: request.headers['x-sapilume-agent-binding'] as string | undefined,
        });
        const isBootstrap = request.url === '/internal/v1/bootstrap/handshake';
        const credHeader = request.headers['x-sapilume-connector-bootstrap'];
        if (isBootstrap && credHeader !== BINDING_CREDENTIAL) {
          response.writeHead(401).end(JSON.stringify({ error: { code: 'INVALID' } }));
          return;
        }
        if (request.url === '/internal/v1/exchange/context') {
          if (contextFails) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ garbage: true }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              contractVersion: CONNECTOR_CONTRACT_VERSION,
              outcome: 'EMPTY_NO_CONSUMER',
              contextText: null,
              runId: 'run-1',
            }),
          );
          return;
        }
        if (request.url === '/internal/v1/exchange/events') {
          if (request.headers['x-sapilume-agent-binding'] !== BINDING_SECRET) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              contractVersion: CONNECTOR_CONTRACT_VERSION,
              outcome: eventOutcome,
              inboxId: 'inbox-1',
              stopCycle: null,
            }),
          );
          return;
        }
        if (request.url === '/internal/v1/exchange/preflight') {
          if (request.headers['x-sapilume-agent-binding'] !== BINDING_SECRET) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              contractVersion: CONNECTOR_CONTRACT_VERSION,
              outcome: preflightOutcome,
              projectResolution:
                preflightOutcome === 'ELIGIBLE'
                  ? 'EXACT'
                  : preflightOutcome === 'PROJECT_UNBOUND'
                    ? 'UNBOUND'
                    : null,
              projectId: null,
              captureEligible: preflightOutcome === 'ELIGIBLE',
              contextEligible,
              captureGeneration: null,
              contextGeneration: null,
              userAction:
                preflightOutcome === 'PROJECT_UNBOUND'
                  ? { zh: '未绑定提示', en: 'Unbound hint' }
                  : null,
            }),
          );
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            contractVersion: CONNECTOR_CONTRACT_VERSION,
            outcome: 'CONNECTED',
            reasonCode: null,
            bindingKeychainAccount: 'binding-reg-1',
            sessionGeneration: 1,
            preference: 'enabled',
            dataUses: [],
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    port = (server.address() as AddressInfo).port;

    writeFileSync(
      join(dataDir, 'control-center.runtime.json'),
      JSON.stringify({
        schemaVersion: 1,
        runtimeId: 'runtime-1',
        installationId: 'installation-1',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-test.localhost:${port}/`,
        startedAtMs: Date.now(),
      }),
    );
  });

  afterEach(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  });

  function environment(): HookBridgeEnvironment {
    return {
      dataDir,
      codexHome,
      coreMainPath: join(dir, 'unused-core-main.js'),
      // Keep kickstart tests off the machine's real LaunchAgent.
      launchAgentPlistPath: join(dir, 'no-such-agent.plist'),
      credentialReader: (service, account) =>
        Promise.resolve(
          service.includes('agent-binding') ? BINDING_SECRET : BINDING_CREDENTIAL,
        ),
      bridgeRequestId: 'bridge-request-test',
    };
  }

  function promptEvent() {
    const event = parseCodexHookPayload(
      readFileSync(join(fixturesDir, 'user-prompt-submit.json'), 'utf8'),
    );
    if (event.kind !== 'USER_PROMPT_SUBMITTED') {
      throw new Error('fixture mismatch');
    }
    return event;
  }

  it('asks the boundary with identity and hints only, never the prompt', async () => {
    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toEqual(['/internal/v1/bootstrap/handshake', '/internal/v1/exchange/preflight']);
    for (const call of calls) {
      expect(JSON.stringify(call.body)).not.toContain('Reply with exactly: ok');
    }
    const preflight = calls[1];
    expect(preflight?.body).toMatchObject({
      agentType: 'codex',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: promptEvent().turnId,
      projectHint: { cwd: '/tmp/sapilume-isolated/work' },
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

  it('marks a gap and still sends capture when the context call fails', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;
    contextFails = true;

    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toContain('/internal/v1/exchange/context');
    expect(paths).toContain('/internal/v1/exchange/events');
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers.at(-1)).toMatchObject({ errorCode: 'CORE_RESPONSE_INVALID' });
  });

  it('calls the bounded context seam when context delivery is eligible', async () => {
    preflightOutcome = 'ELIGIBLE';
    contextEligible = true;

    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toContain('/internal/v1/exchange/context');
    const contextCall = calls.find((call) => call.path === '/internal/v1/exchange/context');
    expect(contextCall?.body).toMatchObject({
      nativeTurnId: promptEvent().turnId,
      projectHint: { cwd: '/tmp/sapilume-isolated/work' },
    });
    expect(JSON.stringify(contextCall?.body)).not.toContain('Reply with exactly: ok');
  });

  it('sends the content event only after an eligible preflight', async () => {
    preflightOutcome = 'ELIGIBLE';
    await evaluateUserPrompt(promptEvent(), environment());

    const paths = calls.map((call) => call.path);
    expect(paths).toEqual([
      '/internal/v1/bootstrap/handshake',
      '/internal/v1/exchange/preflight',
      '/internal/v1/exchange/events',
    ]);
    const event = calls[2];
    expect(event?.body).toMatchObject({
      connectorType: 'codex',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeTurnId: promptEvent().turnId,
      payload: 'Reply with exactly: ok',
    });
    expect(event?.bindingHeader).toBe(BINDING_SECRET);
  });

  it('surfaces the bilingual user action when the boundary reports one', async () => {
    preflightOutcome = 'PROJECT_UNBOUND';
    const result = await handleUserPromptEvent(promptEvent(), environment());
    expect(result.userAction).toBe('未绑定提示 / Unbound hint');
  });

  it('returns null without a user action on plain denials', async () => {
    preflightOutcome = 'DATA_USE_DENIED';
    const result = await handleUserPromptEvent(promptEvent(), environment());
    expect(result.userAction).toBeNull();
    expect(result.contextText).toBeNull();
  });

  it('writes a bounded content-free GapMarker when core cannot evaluate', { timeout: 15_000 }, async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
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
    expect(marker['errorCode']).toBe('CORE_UNREACHABLE');
    expect(JSON.stringify(marker)).not.toContain('Reply with exactly: ok');
    expect(JSON.stringify(marker)).not.toContain(promptEvent().sessionId);

    server = createServer(); // placeholder for afterEach
  });
});

describe('GapMarker rotation', () => {
  it('keeps the diagnostics file bounded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapilume-gap-'));
    try {
      for (let index = 0; index < 5000; index += 1) {
        appendGapMarker(dir, { eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_UNREACHABLE' });
      }
      const content = readFileSync(join(dir, 'platform-diagnostics.jsonl'), 'utf8');
      expect(content.length).toBeLessThanOrEqual(256 * 1024 + 512);
      const lines = content.trim().split('\n');
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
