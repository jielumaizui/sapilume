import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH,
  type AgentConnectorAcceptance,
} from '@sapilume/contracts/agent-connector-contract';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSapilumeOpenCodePlugin } from './plugin.js';

const BOOTSTRAP_CREDENTIAL = 'bootstrap-credential-long-enough';
const BINDING_SECRET = 'binding-secret-long-enough';
const INSTALLATION_ID = '5bc8475a-22bf-4b1f-95b4-5729a0b66a1c';
type OpenCodePluginClient = Parameters<ReturnType<typeof createSapilumeOpenCodePlugin>>[0]['client'];
const ASSISTANT_INFO = {
  id: 'assistant-turn-1',
  sessionID: 'session-1',
  parentID: 'user-turn-1',
  role: 'assistant' as const,
  time: { created: 1_000, completed: 2_000 },
};
function completedEvent(info: unknown = ASSISTANT_INFO) {
  return { event: { type: 'message.updated', properties: { info } } };
}

interface Call {
  readonly path: string;
  readonly body: unknown;
  readonly headers: Record<string, string | string[] | undefined>;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void; readonly reject: (error: unknown) => void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('Sapilume OpenCode plugin bridge', () => {
  let root: string;
  let dataDir: string;
  let pluginDir: string;
  let server: Server;
  let port: number;
  let calls: Call[];
  let captureEligible: boolean;
  let contextEligible: boolean;
  let toasts: unknown[];
  let delayNextContextResponse: (() => Promise<void>) | null;
  let bootstrapResponseGate: Promise<void> | null;
  let eventOutcomes: AgentConnectorAcceptance['outcome'][];
  let rejectBootstrapIdentity: boolean;
  let contextFails: boolean;
  let eventFails: boolean;
  let terminalFails: boolean;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-opencode-plugin-'));
    dataDir = join(root, 'data');
    pluginDir = join(root, 'opencode', 'plugins');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME), `${INSTALLATION_ID}\n`);
    calls = [];
    toasts = [];
    captureEligible = false;
    contextEligible = false;
    delayNextContextResponse = null;
    bootstrapResponseGate = null;
    eventOutcomes = [];
    rejectBootstrapIdentity = false;
    contextFails = false;
    eventFails = false;
    terminalFails = false;
    server = createServer((request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        calls.push({ path: request.url ?? '', body, headers: request.headers });
        const bootstrapPath = request.url === '/internal/v2/connector/bootstrap' || request.url === '/internal/v2/connector/session-ended';
        if (bootstrapPath && request.headers['x-sapilume-connector-bootstrap'] !== BOOTSTRAP_CREDENTIAL) {
          response.writeHead(401).end(JSON.stringify({ error: { code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID' } }));
          return;
        }
        if (bootstrapPath && bootstrapResponseGate !== null) await bootstrapResponseGate;
        if (!bootstrapPath && request.headers['x-sapilume-agent-binding'] !== BINDING_SECRET) {
          response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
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
        if (request.url === '/internal/v2/connector/context' || request.url === '/internal/v2/connector/context/replay') {
          if (contextFails) {
            response.end('{}');
            return;
          }
          const delay = delayNextContextResponse;
          delayNextContextResponse = null;
          if (delay !== null) await delay();
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'PREPARED',
              contextText: 'frozen OpenCode Context',
              contextPackIdentity: 'pack-1',
              runId: 'run-1',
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
          if (terminalFails) {
            response.end('{}');
            return;
          }
          const boundary = body as { boundary?: unknown };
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
    vi.useRealTimers();
    if (process.platform === 'win32') {
      const failures: unknown[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (server !== undefined && server.listening)
          await new Promise<void>((resolveClose, rejectClose) => {
            timer = setTimeout(() => rejectClose(new Error('OpenCode fixture server did not close')), 2_000);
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
      if (failures.length > 0) throw new AggregateError(failures, 'OpenCode plugin fixture cleanup failed');
      return;
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(root, { recursive: true, force: true });
  });

  async function hooks(
    hostCalls: { readonly sessionMessage?: OpenCodePluginClient['session']['message']; readonly showToast?: OpenCodePluginClient['tui']['showToast'] } = {},
  ) {
    return createSapilumeOpenCodePlugin({
      bridgeEnvironment: {
        dataDir,
        installationIdPath: join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME),
        coreServiceDefinitionPath: join(root, 'absent.plist'),
        credentialReader: (service) => Promise.resolve(service.includes('agent-binding') ? BINDING_SECRET : BOOTSTRAP_CREDENTIAL),
        bridgeRequestId: () => 'bridge-request-1',
      },
    })({
      directory: '/workspace',
      client: {
        session: {
          message:
            hostCalls.sessionMessage ??
            (async () => ({
              data: {
                info: {
                  id: 'assistant-turn-1',
                  sessionID: 'session-1',
                  parentID: 'user-turn-1',
                  role: 'assistant',
                  time: { created: 1_000, completed: 2_000 },
                },
                parts: [{ type: 'text', text: 'visible assistant answer' }],
              },
            })),
        },
        tui: {
          showToast:
            hostCalls.showToast ??
            (async (toast) => {
              toasts.push(toast);
            }),
        },
      },
    });
  }

  function diagnostics(): Record<string, unknown>[] {
    return readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('preflights user content before reading it, then places frozen Context in the same system transform and native TUI toast', async () => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    let partReads = 0;
    const output = {
      message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      get parts() {
        partReads += 1;
        return [{ type: 'text', text: 'private user prompt' }];
      },
    };

    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, output);

    expect(partReads).toBe(1);
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
    ]);
    expect(JSON.stringify(calls[1]?.body)).not.toContain('private user prompt');
    expect(calls[3]?.body).toMatchObject({ nativeTurnId: 'user-turn-1', taskText: 'private user prompt' });

    const system = ['existing host system instruction'];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    expect(system).toEqual(['existing host system instruction', 'frozen OpenCode Context']);
    expect(calls.at(-1)).toMatchObject({
      path: '/internal/v2/connector/context/handoff',
      body: {
        nativeSessionId: 'session-1',
        nativeTurnId: 'user-turn-1',
        runId: 'run-1',
        exposureId: 'exposure-1',
        handoff: 'REPORTED',
      },
    });
    expect(toasts).toEqual([
      expect.objectContaining({
        body: { title: 'Sapilume', message: 'Sapilume Context 已添加到本轮对话。', variant: 'info', duration: 5_000 },
        signal: expect.any(AbortSignal),
      }),
    ]);
  });

  it('replays exact Context for both auxiliary and primary model calls, then refuses a revoked replay', async () => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: 'user-turn-1' },
      {
        message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        parts: [{ type: 'text', text: 'private user prompt' }],
      },
    );
    const auxiliary: string[] = [];
    const primary: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system: auxiliary });
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system: primary });
    expect(auxiliary).toEqual(['frozen OpenCode Context']);
    expect(primary).toEqual(['frozen OpenCode Context']);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/context/replay')).toHaveLength(2);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(1);
    expect(toasts).toHaveLength(1);
    contextFails = true;
    const revoked: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system: revoked });
    expect(revoked).toEqual([]);
    expect(toasts).toHaveLength(1);
  });

  it.each(['ineligible', 'missing-text', 'invalid-identity'] as const)('retires already injected Context before a new %s turn', async (failure) => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    const user = (id: string) => ({
      message: { id, sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: `private ${id}` }],
    });
    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'turn-1' }, user('turn-1'));
    const first: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system: first });
    expect(first).toEqual(['frozen OpenCode Context']);
    if (failure === 'ineligible') {
      captureEligible = false;
      contextEligible = false;
    }
    const next = user('turn-2');
    if (failure === 'missing-text') next.parts = [];
    await plugin['chat.message']({ sessionID: 'session-1', messageID: failure === 'invalid-identity' ? 'wrong-id' : 'turn-2' }, next);
    const system: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    expect(system).toEqual([]);
    expect(toasts).toHaveLength(1);
  });

  it('does not inject pending text or report handoff if its exact replay fails', async () => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: 'user-turn-1' },
      {
        message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        parts: [{ type: 'text', text: 'private user prompt' }],
      },
    );
    contextFails = true;
    const system: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    expect(system).toEqual([]);
    expect(toasts).toEqual([]);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/context/handoff')).toEqual([]);
    expect(calls.find((call) => call.path === '/internal/v2/connector/context/replay')?.body).toMatchObject({
      nativeSessionId: 'session-1',
      nativeTurnId: 'user-turn-1',
      runId: 'run-1',
      exposureId: 'exposure-1',
    });
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(1);
  });

  it('keeps capture active when Context delivery fails', async () => {
    captureEligible = true;
    contextEligible = true;
    contextFails = true;
    const plugin = await hooks();
    const output = {
      message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: 'private user prompt' }],
    };

    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, output);
    const system = ['host system'];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });

    expect(calls.some((call) => call.path === '/internal/v2/connector/events')).toBe(true);
    expect(system).toEqual(['host system']);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(diagnostics())).not.toContain('private user prompt');
  });

  it('keeps prepared Context and reports its handoff when capture delivery fails', async () => {
    captureEligible = true;
    contextEligible = true;
    eventFails = true;
    const plugin = await hooks();
    const output = {
      message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: 'private user prompt' }],
    };

    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, output);
    const system = ['host system'];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });

    expect(system).toEqual(['host system', 'frozen OpenCode Context']);
    expect(calls.at(-1)?.path).toBe('/internal/v2/connector/context/handoff');
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(diagnostics())).not.toContain('private user prompt');
  });

  it('bounds a nonsettling assistant message read, releases dispose, and ignores a late resolve', async () => {
    captureEligible = true;
    let hostSignal: AbortSignal | null = null;
    let markMessageStarted!: () => void;
    const messageStarted = new Promise<void>((resolve) => {
      markMessageStarted = resolve;
    });
    let resolveMessage!: (value: Awaited<ReturnType<OpenCodePluginClient['session']['message']>>) => void;
    const plugin = await hooks({
      sessionMessage: (request) => {
        hostSignal = request.signal;
        markMessageStarted();
        return new Promise((resolve) => {
          resolveMessage = resolve;
        });
      },
    });
    vi.useFakeTimers();
    const assistantCapture = plugin.event({
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-turn-1',
            sessionID: 'session-1',
            parentID: 'user-turn-1',
            role: 'assistant',
            time: { created: 1_000, completed: 2_000 },
          },
        },
      },
    });
    await messageStarted;
    expect(calls.filter((call) => call.path.endsWith('/run-boundary'))).toHaveLength(1);
    const disposal = plugin.dispose();
    await vi.runOnlyPendingTimersAsync();
    await Promise.all([assistantCapture, disposal]);

    expect(hostSignal).not.toBeNull();
    expect(hostSignal!.aborted).toBe(true);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(0);
    const diagnosticsBeforeLateResolution = diagnostics();
    expect(diagnosticsBeforeLateResolution).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'OPENCODE_ASSISTANT_MESSAGE_TIMEOUT' })]),
    );
    expect(
      diagnosticsBeforeLateResolution.filter(
        (marker) => marker.eventKind === 'ASSISTANT_STOP_OBSERVED' && marker.errorCode === 'OPENCODE_ASSISTANT_MESSAGE_TIMEOUT',
      ),
    ).toHaveLength(1);

    resolveMessage({
      data: {
        info: {
          id: 'assistant-turn-1',
          sessionID: 'session-1',
          parentID: 'user-turn-1',
          role: 'assistant',
          time: { created: 1_000, completed: 2_000 },
        },
        parts: [{ type: 'text', text: 'late private assistant answer' }],
      },
    });
    await Promise.resolve();
    expect(diagnostics()).toEqual(diagnosticsBeforeLateResolution);
    expect(JSON.stringify(diagnostics())).not.toMatch(/session-1|assistant-turn-1|late private assistant answer/u);
  });

  it('bounds a nonsettling toast, releases dispose, and ignores a late rejection', { timeout: 10_000 }, async () => {
    captureEligible = true;
    contextEligible = true;
    let hostSignal: AbortSignal | null = null;
    let markToastStarted!: () => void;
    const toastStarted = new Promise<void>((resolve) => {
      markToastStarted = resolve;
    });
    let rejectToast!: (error: Error) => void;
    const plugin = await hooks({
      showToast: (request) => {
        hostSignal = request.signal;
        markToastStarted();
        return new Promise((_, reject) => {
          rejectToast = reject;
        });
      },
    });
    const user = {
      message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: 'private user prompt' }],
    };
    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, user);

    const system: string[] = [];
    const transform = plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    await toastStarted;
    const disposal = plugin.dispose();
    await Promise.all([transform, disposal]);

    expect(system).toEqual(['frozen OpenCode Context']);
    expect(hostSignal).not.toBeNull();
    expect(hostSignal!.aborted).toBe(true);
    const diagnosticsBeforeLateRejection = diagnostics();
    expect(diagnosticsBeforeLateRejection).toEqual(
      expect.arrayContaining([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'OPENCODE_TUI_NOTICE_TIMEOUT' })]),
    );
    expect(
      diagnosticsBeforeLateRejection.filter((marker) => marker.eventKind === 'USER_PROMPT_SUBMITTED' && marker.errorCode === 'OPENCODE_TUI_NOTICE_TIMEOUT'),
    ).toHaveLength(1);

    rejectToast(new Error('late toast rejection'));
    await Promise.resolve();
    expect(diagnostics()).toEqual(diagnosticsBeforeLateRejection);
    expect(JSON.stringify(diagnostics())).not.toMatch(/session-1|user-turn-1|private user prompt|late toast rejection/u);
  });

  it('records exact content-free gaps for rejected user and assistant events but not successful outcomes', async () => {
    captureEligible = true;
    eventOutcomes = ['STALE_AGENT_SESSION', 'CAPTURE_BACKPRESSURE', 'NO_CHANGE_IDEMPOTENT', 'ACCEPTED'];
    const user = {
      message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: 'private user prompt' }],
    };
    const assistant = {
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-turn-1',
            sessionID: 'session-1',
            parentID: 'user-turn-1',
            role: 'assistant',
            time: { created: 1_000, completed: 2_000 },
          },
        },
      },
    };

    const rejected = await hooks();
    await rejected['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, user);
    await rejected.event(assistant);
    const successful = await hooks();
    await successful['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, user);
    await successful.event(assistant);

    const markers = diagnostics();
    expect(markers).toEqual([
      expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'STALE_AGENT_SESSION' }),
      expect.objectContaining({ eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);
    expect(JSON.stringify(markers)).not.toMatch(/private user prompt|visible assistant answer|session-1|user-turn-1|assistant-turn-1/u);
  });

  it('rejects a conflicting connector installation identity before content access and records one content-free binding gap', async () => {
    rejectBootstrapIdentity = true;
    const plugin = await hooks();
    let partReads = 0;
    const output = {
      message: { id: 'user-turn-drift', sessionID: 'session-drift', role: 'user' as const, time: { created: 1_000 } },
      get parts() {
        partReads += 1;
        return [{ type: 'text', text: 'private drifted OpenCode prompt' }];
      },
    };

    await plugin['chat.message']({ sessionID: 'session-drift', messageID: 'user-turn-drift' }, output);

    expect(partReads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap']);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'BINDING_CONFLICT' })]);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private drifted OpenCode prompt|session-drift|user-turn-drift/u);
  });

  it('does not read denied user content or manufacture a Context transform', async () => {
    const plugin = await hooks();
    let partReads = 0;
    const output = {
      message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      get parts() {
        partReads += 1;
        return [{ type: 'text', text: 'private user prompt' }];
      },
    };

    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, output);
    const system: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });

    expect(partReads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/preflight']);
    expect(system).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('drops an unconsumed Context instead of delivering it to a later same-session turn', async () => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    const user = (id: string) => ({
      message: { id, sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: `private ${id}` }],
    });

    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, user('user-turn-1'));
    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-2' }, user('user-turn-2'));
    const system: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });

    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/events',
    ]);
    expect(calls.at(-1)?.body).toMatchObject({ nativeTurnId: 'user-turn-2', payload: 'private user-turn-2' });
    expect(system).toEqual([]);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_CONTEXT_TRANSFORM_UNCONSUMED');

    await plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-3' }, user('user-turn-3'));
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    expect(system).toEqual(['frozen OpenCode Context']);
  });

  it.skipIf(process.platform !== 'win32').each(['ineligible', 'missing-text', 'invalid-identity'] as const)(
    'invalidates old pending Context when the next user turn is %s',
    async (failure) => {
      captureEligible = true;
      contextEligible = true;
      const plugin = await hooks();
      const user = (id: string) => ({
        message: { id, sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
        parts: [{ type: 'text', text: `private ${id}` }],
      });
      await plugin['chat.message']({ sessionID: 'session-1', messageID: 'turn-1' }, user('turn-1'));
      if (failure === 'ineligible') {
        captureEligible = false;
        contextEligible = false;
      }
      const second = user('turn-2');
      if (failure === 'missing-text') second.parts = [];
      await plugin['chat.message']({ sessionID: 'session-1', messageID: failure === 'invalid-identity' ? 'wrong-id' : 'turn-2' }, second);
      const system: string[] = [];
      await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
      await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
      expect(system).toEqual([]);
      expect(toasts).toEqual([]);
      captureEligible = true;
      contextEligible = true;
      await plugin['chat.message']({ sessionID: 'session-1', messageID: 'turn-3' }, user('turn-3'));
      await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
      expect(system).toEqual(['frozen OpenCode Context']);
    },
  );

  it('serializes concurrent same-session user callbacks before deciding whether a Context transform is pending', async () => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    let contextRequestStarted: () => void = () => undefined;
    const contextRequest = new Promise<void>((resolve) => {
      contextRequestStarted = resolve;
    });
    let releaseContextResponse: () => void = () => undefined;
    const contextResponseReleased = new Promise<void>((resolve) => {
      releaseContextResponse = resolve;
    });
    delayNextContextResponse = async () => {
      contextRequestStarted();
      await contextResponseReleased;
    };
    const user = (id: string) => ({
      message: { id, sessionID: 'session-1', role: 'user' as const, time: { created: 1_000 } },
      parts: [{ type: 'text', text: `private ${id}` }],
    });

    const first = plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-1' }, user('user-turn-1'));
    void first.catch(() => undefined);
    await Promise.race([
      contextRequest,
      first.then(
        () => {
          throw new Error('first turn settled before its Context request started');
        },
        (error) => {
          throw error;
        },
      ),
    ]);
    const second = plugin['chat.message']({ sessionID: 'session-1', messageID: 'user-turn-2' }, user('user-turn-2'));
    try {
      releaseContextResponse();
      await Promise.all([first, second]);
    } finally {
      releaseContextResponse();
      await Promise.allSettled([first, second]);
    }

    expect(calls.filter((call) => call.path === '/internal/v2/connector/context')).toHaveLength(1);
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(2);
    const system: string[] = [];
    await plugin['experimental.chat.system.transform']({ sessionID: 'session-1' }, { system });
    expect(system).toEqual([]);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_CONTEXT_TRANSFORM_UNCONSUMED');
  });

  it.skipIf(process.platform !== 'win32')('does not resurrect pending Context when a delayed session is evicted at the original capacity', async () => {
    captureEligible = true;
    contextEligible = true;
    const plugin = await hooks();
    const started = deferred();
    const released = deferred();
    delayNextContextResponse = async () => {
      started.resolve();
      await released.promise;
    };
    const first = plugin['chat.message'](
      { sessionID: 'evicted-session', messageID: 'turn-1' },
      {
        message: { id: 'turn-1', sessionID: 'evicted-session', role: 'user', time: { created: 1_000 } },
        parts: [{ type: 'text', text: 'isolated evicted prompt' }],
      },
    );
    void first.catch(() => undefined);
    const deadline = setTimeout(() => started.reject(new Error('delayed Context request did not start')), 5_000);
    try {
      await Promise.race([
        started.promise,
        first.then(() => {
          throw new Error('first turn ended before Context request');
        }),
      ]);
      clearTimeout(deadline);
      for (let index = 0; index < 128; index += 1) {
        await plugin.event({ event: { type: 'session.created', properties: { info: { id: `replacement-${index}` } } } });
      }
      expect(
        calls.some(
          (call) => call.path === '/internal/v2/connector/session-ended' && (call.body as { nativeSessionId?: string }).nativeSessionId === 'evicted-session',
        ),
      ).toBe(true);
      released.resolve();
      await first;
      const system: string[] = [];
      await plugin['experimental.chat.system.transform']({ sessionID: 'evicted-session' }, { system });
      await plugin['experimental.chat.system.transform']({ sessionID: 'evicted-session' }, { system });
      expect(system).toEqual([]);
      expect(toasts).toEqual([]);
    } finally {
      clearTimeout(deadline);
      released.resolve();
      await first;
    }
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('reports terminal metadata before any public body read (capture %s, Context %s)', async (capture, context) => {
    captureEligible = capture;
    contextEligible = context;
    let reads = 0;
    const plugin = await hooks({
      sessionMessage: async () => {
        reads += 1;
        expect(calls.map((call) => call.path)).toEqual([
          '/internal/v2/connector/bootstrap',
          '/internal/v2/connector/preflight',
          '/internal/v2/connector/run-boundary',
        ]);
        return { data: { info: ASSISTANT_INFO, parts: [{ type: 'text', text: 'visible assistant answer' }] } };
      },
    });
    await plugin.event(completedEvent());
    expect(reads).toBe(capture ? 1 : 0);
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      ...(capture ? ['/internal/v2/connector/events'] : []),
    ]);
    expect(calls[1]?.body).toMatchObject({ eventKind: 'ASSISTANT_STOP_OBSERVED', nativeTurnId: 'user-turn-1' });
    expect(calls[2]?.body).toMatchObject({ boundary: 'TERMINAL', nativeSessionId: 'session-1', nativeTurnId: 'user-turn-1' });
    expect(calls[2]?.body).not.toHaveProperty('payload');
    if (capture) expect(calls[3]?.body).toMatchObject({ payload: 'visible assistant answer', finality: 'TERMINAL' });
  });

  it.each(['empty', 'throw', 'wrong-session', 'missing'] as const)('retains terminal before a body failure: %s', async (mode) => {
    captureEligible = true;
    const plugin = await hooks({
      sessionMessage: async () => {
        expect(calls.at(-1)?.path).toBe('/internal/v2/connector/run-boundary');
        if (mode === 'throw') throw new Error('synthetic private body failure');
        if (mode === 'missing') return {};
        return {
          data: {
            info: mode === 'wrong-session' ? { ...ASSISTANT_INFO, sessionID: 'wrong-session' } : ASSISTANT_INFO,
            parts: mode === 'empty' ? [] : [{ type: 'text', text: 'private assistant body' }],
          },
        };
      },
    });
    await plugin.event(completedEvent());
    expect(calls.filter((call) => call.path.endsWith('/run-boundary'))).toHaveLength(1);
    expect(calls.filter((call) => call.path.endsWith('/events'))).toHaveLength(0);
    expect(diagnostics()).toHaveLength(1);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private|wrong-session|user-turn-1/u);
  });

  it('diagnoses terminal transport failure before any body access and retries only on a new native callback', async () => {
    captureEligible = true;
    terminalFails = true;
    let reads = 0;
    const plugin = await hooks({
      sessionMessage: async () => {
        reads += 1;
        return {};
      },
    });
    await plugin.event(completedEvent());
    expect(reads).toBe(0);
    expect(calls.filter((call) => call.path.endsWith('/run-boundary'))).toHaveLength(1);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'RUN_BOUNDARY', errorCode: 'CORE_RESPONSE_INVALID' })]);
    terminalFails = false;
    await plugin.event(completedEvent());
    const terminals = calls.filter((call) => call.path.endsWith('/run-boundary'));
    expect(terminals).toHaveLength(2);
    expect((terminals[0]!.body as { eventId: string }).eventId).toBe((terminals[1]!.body as { eventId: string }).eventId);
    expect(reads).toBe(1);
  });

  it.each([
    { ...ASSISTANT_INFO, sessionID: '' },
    { ...ASSISTANT_INFO, time: { created: 1_000 } },
    { ...ASSISTANT_INFO, time: { created: 2_000, completed: 1_000 } },
    { ...ASSISTANT_INFO, time: { created: 1.5, completed: 2_000 } },
    { ...ASSISTANT_INFO, role: 'user' },
  ])('does not infer a terminal from invalid or incomplete native metadata %#', async (info) => {
    captureEligible = true;
    let reads = 0;
    const plugin = await hooks({
      sessionMessage: async () => {
        reads += 1;
        return {};
      },
    });
    await plugin.event(completedEvent(info));
    expect(calls).toEqual([]);
    expect(reads).toBe(0);
  });

  it('does not read an assistant message whose public user-turn parent is absent', async () => {
    const plugin = await hooks();

    await plugin.event({
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'assistant-turn-1',
            sessionID: 'session-1',
            role: 'assistant',
            time: { created: 1_000, completed: 2_000 },
          },
        },
      },
    });

    expect(calls).toEqual([]);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_ASSISTANT_PARENT_INVALID');
    expect(markers).not.toContain('assistant-turn-1');
  });

  it('records a content-free gap when a capture-eligible user turn has no visible text', async () => {
    captureEligible = true;
    const plugin = await hooks();

    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: 'user-turn-1' },
      {
        message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        parts: [{ type: 'file' }],
      },
    );

    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
    ]);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_USER_VISIBLE_TEXT_UNAVAILABLE');
    expect(markers).not.toContain('session-1');
  });

  it('rejects an over-budget visible prompt without constructing a connector payload', async () => {
    captureEligible = true;
    const plugin = await hooks();
    const oversizedText = 'x'.repeat(AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES + 1);

    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: 'user-turn-1' },
      {
        message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        parts: [{ type: 'text', text: oversizedText }],
      },
    );

    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
    ]);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_USER_VISIBLE_TEXT_UNAVAILABLE');
    expect(markers).not.toContain(oversizedText);
  });

  it('bounds the public message-part walk before inspecting content', async () => {
    captureEligible = true;
    const plugin = await hooks();
    const parts = Array.from({ length: 4_097 }, () => ({ type: 'file' }));

    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: 'user-turn-1' },
      {
        message: { id: 'user-turn-1', sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        parts,
      },
    );

    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
    ]);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_USER_VISIBLE_TEXT_UNAVAILABLE');
  });

  it('rejects oversized native metadata before prompt access', async () => {
    const plugin = await hooks();
    let partReads = 0;
    const oversizedId = 'x'.repeat(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH + 1);

    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: oversizedId },
      {
        message: { id: oversizedId, sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        get parts() {
          partReads += 1;
          return [{ type: 'text', text: 'private user prompt' }];
        },
      },
    );

    expect(calls).toEqual([]);
    expect(partReads).toBe(0);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_USER_MESSAGE_INVALID');
    expect(markers).not.toContain('private user prompt');
  });

  it('bounds live native-session tracking by closing the least-recent session before admitting another', async () => {
    const plugin = await hooks();

    for (let index = 0; index <= 128; index += 1) {
      await plugin.event({ event: { type: 'session.created', properties: { info: { id: `session-${index}` } } } });
    }

    const ended = calls.filter((call) => call.path === '/internal/v2/connector/session-ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.body).toMatchObject({
      nativeSessionId: 'session-0',
      reason: 'opencode_session_capacity_evicted',
    });
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_SESSION_TRACKING_CAPACITY_REACHED');
    expect(markers).not.toContain('session-0');
  });

  it('rejects concurrent session-operation flooding before it can exceed the bridge admission bound', async () => {
    const plugin = await hooks();
    let releaseBootstrapResponse: () => void = () => undefined;
    bootstrapResponseGate = new Promise<void>((resolve) => {
      releaseBootstrapResponse = resolve;
    });
    let observeRequest!: (request: Parameters<Parameters<typeof server.on>[1]>[0]) => void;
    const bootstrapRequestsAtCapacity = new Promise<void>((resolve) => {
      let requestCount = 0;
      observeRequest = (request) => {
        if (request.url !== '/internal/v2/connector/bootstrap') return;
        requestCount += 1;
        if (requestCount !== 128) return;
        server.off('request', observeRequest);
        resolve();
      };
      server.on('request', observeRequest);
    });

    const operations = Array.from({ length: 129 }, (_, index) =>
      plugin.event({
        event: {
          type: 'session.created',
          properties: { info: { id: `concurrent-session-${index}` } },
        },
      }),
    );
    const settled = Promise.all(operations);
    void settled.catch(() => undefined);
    try {
      await Promise.race([
        bootstrapRequestsAtCapacity,
        settled.then(
          () => {
            throw new Error('session operations settled before bootstrap capacity was reached');
          },
          (error) => {
            throw error;
          },
        ),
      ]);
      releaseBootstrapResponse();
      await settled;

      expect(calls.filter((call) => call.path === '/internal/v2/connector/bootstrap')).toHaveLength(128);
      const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
      expect(markers).toContain('OPENCODE_SESSION_TRACKING_CAPACITY_REACHED');
    } finally {
      server.off('request', observeRequest);
      releaseBootstrapResponse();
      await Promise.allSettled(operations);
    }
  });

  it('uses generic bootstrap/end routes for native session lifecycle and rejects a mismatched user identity before content access', async () => {
    const plugin = await hooks();
    await plugin.event({ event: { type: 'session.created', properties: { info: { id: 'session-1' } } } });
    await plugin.event({ event: { type: 'session.deleted', properties: { info: { id: 'session-1' } } } });

    let partReads = 0;
    await plugin['chat.message'](
      { sessionID: 'session-1', messageID: 'user-turn-1' },
      {
        message: { id: 'other-turn', sessionID: 'session-1', role: 'user', time: { created: 1_000 } },
        get parts() {
          partReads += 1;
          return [{ type: 'text', text: 'private user prompt' }];
        },
      },
    );

    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/session-ended']);
    expect(calls[0]?.body).toMatchObject({
      agentType: 'opencode',
      nativeSessionId: 'session-1',
      lifecycleSource: 'STARTUP',
    });
    expect(calls[1]?.body).toMatchObject({
      agentType: 'opencode',
      nativeSessionId: 'session-1',
      reason: 'opencode_session_deleted',
    });
    expect(partReads).toBe(0);
    const markers = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(markers).toContain('OPENCODE_USER_MESSAGE_INVALID');
    expect(markers).not.toContain('private user prompt');
  });
});
