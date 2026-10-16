import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorAcceptance } from '@sapilume/contracts/agent-connector-contract';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSapilumeOpenClawPlugin, defaultOpenClawPluginBridgeEnvironment, readOpenClawInstallationId } from './plugin.js';

const INSTALLATION_ID = '550a3c7d-66c2-4f1f-8c4d-9ddb88bf4280';
const BOOTSTRAP = 'bootstrap-credential-long-enough';
const BINDING = 'binding-secret-long-enough';
interface Call {
  readonly path: string;
  readonly body: unknown;
}

interface EventCall extends Call {
  readonly body: Readonly<Record<string, unknown>>;
}

function isEventCall(call: Call, eventKind: string): call is EventCall {
  return (
    call.path === '/internal/v2/connector/events' &&
    typeof call.body === 'object' &&
    call.body !== null &&
    !Array.isArray(call.body) &&
    (call.body as Record<string, unknown>)['eventKind'] === eventKind
  );
}

describe('Sapilume OpenClaw native plugin bridge', () => {
  let root: string;
  let dataDir: string;
  let installationIdPath: string;
  let server: Server;
  let port: number;
  let calls: Call[];
  let captureEligible: boolean;
  let contextEligible: boolean;
  let eventOutcomes: AgentConnectorAcceptance['outcome'][];
  let rejectBootstrapIdentity: boolean;
  let contextFails: boolean;
  let contextReplayRejected: boolean;
  let eventFails: boolean;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-plugin-'));
    dataDir = join(root, 'data');
    installationIdPath = join(root, 'plugin', OPENCLAW_INSTALLATION_ID_FILENAME);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(root, 'plugin'), { recursive: true });
    writeFileSync(installationIdPath, `${INSTALLATION_ID}\n`);
    calls = [];
    captureEligible = false;
    contextEligible = false;
    eventOutcomes = [];
    rejectBootstrapIdentity = false;
    contextFails = false;
    contextReplayRejected = false;
    eventFails = false;
    server = createServer((request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200).end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        calls.push({ path: request.url ?? '', body });
        response.setHeader('content-type', 'application/json');
        if (request.url === '/internal/v2/connector/bootstrap') {
          response.end(
            JSON.stringify(
              rejectBootstrapIdentity
                ? {
                    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                    outcome: 'REBIND_REQUIRED',
                    reasonCode: 'BINDING_CONFLICT',
                    bindingKeychainAccount: null,
                    sessionGeneration: null,
                    preference: 'enabled',
                  }
                : {
                    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                    outcome: 'CONNECTED',
                    reasonCode: null,
                    bindingKeychainAccount: 'binding-account',
                    sessionGeneration: 1,
                    preference: 'enabled',
                  },
            ),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/preflight') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: captureEligible || contextEligible ? 'ELIGIBLE' : 'DATA_USE_DENIED',
              captureEligible,
              contextEligible,
              captureGeneration: captureEligible ? 1 : null,
              contextGeneration: contextEligible ? 1 : null,
              deletionGeneration: 0,
              userAction: null,
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/context/replay' && (contextReplayRejected || !contextEligible)) {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'REJECTED',
              contextText: null,
              contextPackIdentity: null,
              runId: null,
              exposureId: null,
              explanationSummary: { includedCount: 0, excludedCount: 0, truncated: false, reasonCodes: [] },
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/context' || request.url === '/internal/v2/connector/context/replay') {
          if (contextFails) {
            response.end('{}');
            return;
          }
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'PREPARED',
              contextText: 'frozen OpenClaw Context',
              contextPackIdentity: 'pack-1',
              runId: 'context-run',
              exposureId: 'exposure-1',
              explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: ['INCLUDED'] },
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/events') {
          if (eventFails) {
            response.end('{}');
            return;
          }
          const outcome = eventOutcomes.shift() ?? 'ACCEPTED';
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome,
              inboxId: outcome === 'ACCEPTED' ? 'inbox-1' : null,
              stopCycle: null,
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/run-boundary') {
          const boundary = body as { boundary?: unknown };
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'RECORDED',
              runId: 'context-run',
              state: boundary.boundary === 'TERMINAL' ? 'ENDED' : 'OPEN',
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/context/handoff') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'RECORDED',
              handoff: 'REPORTED',
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/session-ended') {
          response.end(JSON.stringify({ contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'ENDED' }));
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') server.off('error', rejectListen);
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
  });
  afterEach(async () => {
    if (process.platform === 'win32') {
      const failures: unknown[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (server !== undefined && server.listening)
          await new Promise<void>((resolveClose, rejectClose) => {
            timer = setTimeout(() => rejectClose(new Error('OpenClaw fixture server did not close')), 2_000);
            server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
            server.closeAllConnections();
          });
      } catch (error) {
        failures.push(error);
      } finally {
        clearTimeout(timer);
      }
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) throw new AggregateError(failures, 'OpenClaw plugin fixture cleanup failed');
      return;
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(root, { recursive: true, force: true });
  });
  function extension() {
    return createSapilumeOpenClawPlugin({
      bridgeEnvironment: {
        dataDir,
        installationIdPath,
        credentialReader: (service) => Promise.resolve(service.includes('agent-binding') ? BINDING : BOOTSTRAP),
        bridgeRequestId: () => 'openclaw-bridge-request',
      },
    });
  }
  function api() {
    const handlers: Record<string, ((event: never, context: never) => Promise<unknown>) | undefined> = {};
    return {
      handlers,
      on(name: string, handler: (event: never, context: never) => Promise<unknown>) {
        handlers[name] = handler;
      },
    };
  }
  function diagnostics(): Record<string, unknown>[] {
    return readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('preflights before reading the native prompt, captures the terminal agent_end, and injects same-turn Context', async () => {
    captureEligible = true;
    contextEligible = true;
    const host = api();
    extension().register(host as never);
    let promptReads = 0;
    const prepared = await host.handlers['agent_turn_prepare']?.(
      {
        get prompt() {
          promptReads += 1;
          return 'private OpenClaw prompt';
        },
        sessionKey: 'agent:main:channel',
        runId: 'run-1',
      } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-1' } as never,
    );
    expect(promptReads).toBe(1);
    expect(prepared).toEqual({ appendContext: 'frozen OpenClaw Context' });
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
      '/internal/v2/connector/context/replay',
      '/internal/v2/connector/context/handoff',
    ]);
    expect(JSON.stringify(calls[1]?.body)).not.toContain('private OpenClaw prompt');
    expect(calls.at(-1)?.body).toMatchObject({
      nativeSessionId: 'agent:main:channel',
      nativeTurnId: 'run-1',
      runId: 'context-run',
      exposureId: 'exposure-1',
      handoff: 'REPORTED',
    });
    await host.handlers['agent_end']?.(
      {
        sessionKey: 'agent:main:channel',
        runId: 'run-1',
        success: true,
        messages: [
          { role: 'user', content: 'private OpenClaw prompt' },
          { role: 'assistant', content: [{ type: 'text', text: 'native terminal answer' }] },
        ],
      } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-1' } as never,
    );
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events').map((call) => call.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeTurnId: 'run-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          payload: 'native terminal answer',
          finality: 'TERMINAL',
        }),
      ]),
    );
  });

  it.each(['rejected', 'unavailable'] as const)('does not reuse a cached Context when exact replay is %s on repeated prepare', async (outcome) => {
    contextEligible = true;
    const host = api();
    extension().register(host as never);
    const event = { prompt: 'private OpenClaw prompt', sessionKey: 'session-1', runId: 'turn-1' };
    await expect(host.handlers['agent_turn_prepare']?.(event as never, {} as never)).resolves.toEqual({ appendContext: 'frozen OpenClaw Context' });
    contextReplayRejected = outcome === 'rejected';
    contextFails = outcome === 'unavailable';
    await expect(host.handlers['agent_turn_prepare']?.(event as never, {} as never)).resolves.toBeUndefined();
  });
  it('keeps capture active when Context delivery fails', async () => {
    captureEligible = true;
    contextEligible = true;
    contextFails = true;
    const host = api();
    extension().register(host as never);

    await expect(
      host.handlers['agent_turn_prepare']?.({ prompt: 'private OpenClaw prompt', sessionKey: 'session-1', runId: 'turn-1' } as never, {} as never),
    ).resolves.toBeUndefined();

    expect(calls.some((call) => isEventCall(call, 'USER_PROMPT_SUBMITTED'))).toBe(true);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(diagnostics())).not.toContain('private OpenClaw prompt');
  });

  it('keeps prepared Context and reports its handoff when capture delivery fails', async () => {
    captureEligible = true;
    contextEligible = true;
    eventFails = true;
    const host = api();
    extension().register(host as never);

    await expect(
      host.handlers['agent_turn_prepare']?.({ prompt: 'private OpenClaw prompt', sessionKey: 'session-1', runId: 'turn-1' } as never, {} as never),
    ).resolves.toEqual({ appendContext: 'frozen OpenClaw Context' });

    expect(calls.at(-1)?.path).toBe('/internal/v2/connector/context/handoff');
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(diagnostics())).not.toContain('private OpenClaw prompt');
  });

  if (process.platform === 'win32') {
    it.each([false, true])('bounds fire-and-forget hooks and admits work after release (first callback fails: %s)', async (failFirst) => {
      captureEligible = true;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let firstRead = true;
      const host = api();
      createSapilumeOpenClawPlugin({
        bridgeEnvironment: {
          dataDir,
          installationIdPath,
          bridgeRequestId: () => 'bounded-hook-request',
          credentialReader: async (service) => {
            if (firstRead) {
              firstRead = false;
              entered();
              await blocked;
              if (failFirst) throw new Error('ISOLATED_CREDENTIAL_FAILURE');
            }
            return service.includes('agent-binding') ? BINDING : BOOTSTRAP;
          },
        },
      }).register(host as never);
      const prepare = host.handlers['agent_turn_prepare']!;
      const end = host.handlers['agent_end']!;
      const pending: Promise<unknown>[] = [];
      let bodyReads = 0;
      let startDeadline: ReturnType<typeof setTimeout> | undefined;
      try {
        pending.push(prepare({ sessionKey: 'bounded-session', runId: 'first', prompt: 'isolated prompt' } as never, {} as never));
        await Promise.race([
          started,
          new Promise<never>((_resolve, reject) => {
            startDeadline = setTimeout(() => reject(new Error('FIRST_HOOK_DID_NOT_REACH_CREDENTIAL_READ')), 5_000);
          }),
        ]);
        clearTimeout(startDeadline);
        for (let index = 0; index < 127; index += 1) {
          pending.push(end({ sessionKey: 'bounded-session', runId: `unknown-${index}`, success: true } as never, {} as never));
        }
        const excess: Promise<unknown>[] = [];
        for (let index = 0; index < 8; index += 1) {
          excess.push(
            end(
              {
                sessionKey: 'bounded-session',
                runId: `excess-${index}`,
                success: true,
                get messages() {
                  bodyReads += 1;
                  throw new Error('PRIVATE_BODY_MUST_NOT_BE_READ');
                },
              } as never,
              {} as never,
            ),
          );
        }
        pending.push(...excess);
        let excessDeadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const settled = await Promise.race([
            Promise.all(excess).then(() => true),
            new Promise<boolean>((resolve) => {
              excessDeadline = setTimeout(() => resolve(false), 1_000);
            }),
          ]);
          expect(settled, 'excess hooks must be rejected while the admitted callback remains blocked').toBe(true);
        } finally {
          clearTimeout(excessDeadline);
        }
        expect(bodyReads).toBe(0);
        expect(diagnostics().filter((entry) => JSON.stringify(entry).includes('OPENCLAW_HOOK_CAPACITY_REACHED'))).toHaveLength(8);
        expect(JSON.stringify(diagnostics())).not.toContain('PRIVATE_BODY');
      } finally {
        clearTimeout(startDeadline);
        release();
        await Promise.all(pending);
      }
      await prepare({ sessionKey: 'bounded-session', runId: 'after-release', prompt: 'new isolated prompt' } as never, {} as never);
      expect(calls.filter((call) => call.path === '/internal/v2/connector/events').map((call) => call.body)).toEqual(
        expect.arrayContaining([expect.objectContaining({ nativeTurnId: 'after-release', eventKind: 'USER_PROMPT_SUBMITTED' })]),
      );
    });

    it.each(['denied', 'allowed', 'throws'] as const)('reads OpenClaw terminal content only inside authorized capture: %s', async (mode) => {
      captureEligible = true;
      const host = api();
      extension().register(host as never);
      const context = { sessionKey: 'agent:main:channel', runId: 'run-1' };
      await host.handlers['agent_turn_prepare']?.({ ...context, prompt: 'user prompt' } as never, context as never);
      captureEligible = mode !== 'denied';
      let reads = 0;
      const terminalHandler = host.handlers['agent_end'];
      if (terminalHandler === undefined) throw new Error('agent_end was not registered');
      await expect(
        terminalHandler(
          {
            ...context,
            success: true,
            get messages() {
              reads += 1;
              if (mode !== 'allowed') throw new Error('private terminal getter failure');
              return [{ role: 'assistant', content: 'terminal answer 中文' }];
            },
          } as never,
          context as never,
        ),
      ).resolves.toBeUndefined();
      expect(reads).toBe(mode === 'denied' ? 0 : 1);
      const terminal = calls.filter((call) => isEventCall(call, 'ASSISTANT_STOP_OBSERVED'));
      expect(terminal).toHaveLength(mode === 'allowed' ? 1 : 0);
      if (mode === 'allowed') expect(terminal[0]?.body['payload']).toBe('terminal answer 中文');
      if (mode === 'throws') expect(diagnostics()).toEqual([expect.objectContaining({ errorCode: 'OPENCLAW_ASSISTANT_CAPTURE_FAILED' })]);
    });
  }

  it('records exact content-free gaps for rejected user and assistant events but not successful outcomes', async () => {
    captureEligible = true;
    eventOutcomes = ['STALE_AGENT_SESSION', 'CAPTURE_BACKPRESSURE', 'NO_CHANGE_IDEMPOTENT', 'ACCEPTED'];
    const exercise = async (runId: string): Promise<void> => {
      const host = api();
      extension().register(host as never);
      const context = { sessionKey: 'agent:main:channel', runId } as never;
      await host.handlers['agent_turn_prepare']?.({ prompt: 'private OpenClaw prompt', sessionKey: 'agent:main:channel', runId } as never, context);
      await host.handlers['agent_end']?.(
        {
          sessionKey: 'agent:main:channel',
          runId,
          success: true,
          messages: [{ role: 'assistant', content: 'private OpenClaw assistant answer' }],
        } as never,
        context,
      );
    };

    await exercise('run-rejected');
    await exercise('run-successful');

    const markers = diagnostics();
    expect(markers).toEqual([
      expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'STALE_AGENT_SESSION' }),
      expect.objectContaining({ eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);
    expect(JSON.stringify(markers)).not.toMatch(/private OpenClaw|agent:main:channel|run-rejected|run-successful/u);
  });

  it('rejects a conflicting connector installation identity before prompt access and records one content-free binding gap', async () => {
    rejectBootstrapIdentity = true;
    const host = api();
    extension().register(host as never);
    let promptReads = 0;
    await host.handlers['agent_turn_prepare']?.(
      {
        get prompt() {
          promptReads += 1;
          return 'private drifted OpenClaw prompt';
        },
        sessionKey: 'agent:main:drift',
        runId: 'run-drift',
      } as never,
      { sessionKey: 'agent:main:drift', runId: 'run-drift' } as never,
    );

    expect(promptReads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap']);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'BINDING_CONFLICT' })]);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private drifted OpenClaw prompt|agent:main:drift|run-drift/u);
  });

  it('does not read a denied prompt, does not correlate a mismatched terminal event, and closes only an exact session', async () => {
    const host = api();
    extension().register(host as never);
    let reads = 0;
    await host.handlers['agent_turn_prepare']?.(
      {
        get prompt() {
          reads += 1;
          return 'never read';
        },
        sessionKey: 'agent:main:channel',
        runId: 'run-1',
      } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-1' } as never,
    );
    expect(reads).toBe(0);
    captureEligible = true;
    await host.handlers['agent_turn_prepare']?.(
      { prompt: 'permitted', sessionKey: 'agent:main:channel', runId: 'run-2' } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-2' } as never,
    );
    await host.handlers['agent_end']?.(
      {
        sessionKey: 'agent:other:channel',
        runId: 'run-2',
        success: true,
        messages: [{ role: 'assistant', content: 'must not capture' }],
      } as never,
      { sessionKey: 'agent:other:channel', runId: 'run-2' } as never,
    );
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(1);
    await host.handlers['session_end']?.({ sessionKey: 'agent:main:channel', reason: 'native end' } as never, { sessionKey: 'agent:main:channel' } as never);
    expect(calls.at(-1)?.path).toBe('/internal/v2/connector/session-ended');
  });

  it('rejects malformed installation identity without falling back to a profile path', () => {
    writeFileSync(installationIdPath, 'not-a-sapilume-id\n');
    expect(() => readOpenClawInstallationId(installationIdPath)).toThrow('OpenClaw plugin installation identity is invalid');
  });

  it('preserves the exact pending turn after a terminal callback from another session', async () => {
    captureEligible = true;
    const host = api();
    extension().register(host as never);
    const identity = { sessionKey: 'session-owner', runId: 'shared-run-id' };
    await host.handlers['agent_turn_prepare']?.({ ...identity, prompt: 'owner prompt' } as never, identity as never);
    await host.handlers['agent_end']?.(
      { ...identity, sessionKey: 'other-session', success: true, messages: [{ role: 'assistant', content: 'wrong result' }] } as never,
      { ...identity, sessionKey: 'other-session' } as never,
    );
    await host.handlers['agent_end']?.({ ...identity, success: true, messages: [{ role: 'assistant', content: 'owner result' }] } as never, identity as never);
    const results = calls.filter((call) => isEventCall(call, 'ASSISTANT_STOP_OBSERVED'));
    expect(results).toHaveLength(1);
    expect(results[0]?.body).toMatchObject({ nativeSessionId: identity.sessionKey, payload: 'owner result' });
  });

  it('reports an unsuccessful native run as UNKNOWN without reading or capturing assistant content', async () => {
    captureEligible = true;
    const host = api();
    extension().register(host as never);
    const identity = { sessionKey: 'session-failed', runId: 'run-failed' };
    await host.handlers['agent_turn_prepare']?.({ ...identity, prompt: 'failed task' } as never, identity as never);
    let reads = 0;
    await host.handlers['agent_end']?.(
      {
        ...identity,
        success: false,
        get messages() {
          reads += 1;
          throw new Error('failed result must not be read');
        },
      } as never,
      identity as never,
    );
    expect(reads).toBe(0);
    expect(calls.filter((call) => isEventCall(call, 'ASSISTANT_STOP_OBSERVED'))).toHaveLength(0);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/run-boundary').at(-1)?.body).toMatchObject({
      nativeSessionId: identity.sessionKey,
      nativeTurnId: identity.runId,
      boundary: 'UNKNOWN',
    });
  });

  it('rechecks Context eligibility on a repeated public prepare hook and never captures an opaque terminal message', async () => {
    captureEligible = true;
    contextEligible = true;
    const host = api();
    extension().register(host as never);
    const event = {
      prompt: [{ type: 'text', text: 'repeatable native prompt' }],
      sessionKey: 'agent:main:channel',
      runId: 'run-repeat',
    } as never;
    const context = { sessionKey: 'agent:main:channel', runId: 'run-repeat' } as never;
    await expect(host.handlers['agent_turn_prepare']?.(event, context)).resolves.toEqual({
      appendContext: 'frozen OpenClaw Context',
    });
    await expect(host.handlers['agent_turn_prepare']?.(event, context)).resolves.toEqual({
      appendContext: 'frozen OpenClaw Context',
    });
    contextEligible = false;
    await expect(host.handlers['agent_turn_prepare']?.(event, context)).resolves.toBeUndefined();
    await host.handlers['agent_end']?.(
      {
        sessionKey: 'agent:main:channel',
        runId: 'run-repeat',
        success: true,
        messages: [{ role: 'assistant', content: [{ type: 'tool' }] }],
      } as never,
      context,
    );
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(1);
  });

  it('fails closed for conflicting hook identities, an opaque prompt, and unsuccessful terminal completion', async () => {
    captureEligible = true;
    const host = api();
    extension().register(host as never);
    let reads = 0;
    await host.handlers['agent_turn_prepare']?.(
      {
        get prompt() {
          reads += 1;
          return 'must not read';
        },
        sessionKey: 'agent:one:channel',
        runId: 'run-conflict',
      } as never,
      { sessionKey: 'agent:two:channel', runId: 'run-conflict' } as never,
    );
    expect(reads).toBe(0);
    const context = { sessionKey: 'agent:main:channel', runId: 'run-opaque' } as never;
    await host.handlers['agent_turn_prepare']?.({ prompt: [{ type: 'tool' }], sessionKey: 'agent:main:channel', runId: 'run-opaque' } as never, context);
    await host.handlers['agent_turn_prepare']?.(
      { prompt: 'accepted', sessionKey: 'agent:main:channel', runId: 'run-unsuccessful' } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-unsuccessful' } as never,
    );
    await host.handlers['agent_end']?.(
      {
        sessionKey: 'agent:main:channel',
        runId: 'run-unsuccessful',
        success: false,
        messages: [{ role: 'assistant', content: 'must not capture' }],
      } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-unsuccessful' } as never,
    );
    await host.handlers['session_end']?.({ sessionKey: 'agent:one:channel' } as never, { sessionKey: 'agent:two:channel' } as never);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(1);
  });

  it('records bridge failures as gaps without retaining content and derives its default identity from the canonical Sapilume data path', async () => {
    const previousState = process.env['OPENCLAW_STATE_DIR'];
    const previousData = process.env['SAPILUME_DATA_DIR'];
    try {
      process.env['OPENCLAW_STATE_DIR'] = join(root, 'state');
      process.env['SAPILUME_DATA_DIR'] = dataDir;
      expect(defaultOpenClawPluginBridgeEnvironment().installationIdPath).toBe(
        join(dataDir, 'agent-extensions', 'openclaw', OPENCLAW_INSTALLATION_ID_FILENAME),
      );
    } finally {
      if (previousState === undefined) delete process.env['OPENCLAW_STATE_DIR'];
      else process.env['OPENCLAW_STATE_DIR'] = previousState;
      if (previousData === undefined) delete process.env['SAPILUME_DATA_DIR'];
      else process.env['SAPILUME_DATA_DIR'] = previousData;
    }
    captureEligible = true;
    const host = api();
    extension().register(host as never);
    const context = { sessionKey: 'agent:main:channel', runId: 'run-failure' } as never;
    await host.handlers['agent_turn_prepare']?.(
      {
        prompt: 'accepted before local identity failure',
        sessionKey: 'agent:main:channel',
        runId: 'run-failure',
      } as never,
      context,
    );
    writeFileSync(installationIdPath, 'invalid\n');
    await host.handlers['agent_turn_prepare']?.(
      {
        prompt: 'must not be reread after local failure',
        sessionKey: 'agent:main:channel',
        runId: 'run-failure',
      } as never,
      context,
    );
    await host.handlers['agent_end']?.(
      {
        sessionKey: 'agent:main:channel',
        runId: 'run-failure',
        success: true,
        messages: [{ role: 'assistant', content: 'must not cross the bridge' }],
      } as never,
      context,
    );
    await host.handlers['session_end']?.({ sessionKey: 'agent:main:channel' } as never, { sessionKey: 'agent:main:channel' } as never);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(2);
  });

  it('bounds process-local run coordination instead of retaining an unbounded second turn owner', async () => {
    captureEligible = true;
    const host = api();
    extension().register(host as never);
    for (let index = 0; index < 128; index += 1) {
      await host.handlers['agent_turn_prepare']?.(
        { prompt: `turn ${index}`, sessionKey: 'agent:main:channel', runId: `run-${index}` } as never,
        { sessionKey: 'agent:main:channel', runId: `run-${index}` } as never,
      );
    }
    let reads = 0;
    await host.handlers['agent_turn_prepare']?.(
      {
        get prompt() {
          reads += 1;
          return 'must not enter the map';
        },
        sessionKey: 'agent:main:channel',
        runId: 'run-overflow',
      } as never,
      { sessionKey: 'agent:main:channel', runId: 'run-overflow' } as never,
    );
    expect(reads).toBe(0);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(128);
  });
});
