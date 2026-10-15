import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorAcceptance } from '@sapilume/contracts/agent-connector-contract';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES,
  createSapilumeClinePlugin,
  defaultClinePluginBridgeEnvironment,
  handleClineSessionShutdown,
  handleClineSessionShutdownPayload,
  readClineInstallationId,
} from './plugin.js';

const BOOTSTRAP_CREDENTIAL = 'bootstrap-credential-long-enough';
const BINDING_SECRET = 'binding-secret-long-enough';
const INSTALLATION_ID = 'b5a421a7-41ef-4cae-ad16-6c1943bbd3e3';
interface Call {
  readonly path: string;
  readonly body: unknown;
}

describe('Sapilume Cline native plugin bridge', () => {
  let root: string;
  let dataDir: string;
  let installationIdPath: string;
  let server: Server;
  let calls: Call[];
  let port: number;
  let captureEligible: boolean;
  let contextEligible: boolean;
  let eventOutcomes: AgentConnectorAcceptance['outcome'][];
  let rejectBootstrapIdentity: boolean;
  let contextFails: boolean;
  let contextReplayRejected: boolean;
  let eventFails: boolean;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'sapilume-cline-plugin-'));
    dataDir = join(root, 'data');
    installationIdPath = join(root, 'plugins', CLINE_INSTALLATION_ID_FILENAME);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(root, 'plugins'), { recursive: true });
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
        response.writeHead(200, { 'content-type': 'application/json' });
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
              contextText: 'frozen Cline Context',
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
            timer = setTimeout(() => rejectClose(new Error('Cline fixture server did not close')), 2_000);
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
      if (failures.length > 0) throw new AggregateError(failures, 'Cline plugin fixture cleanup failed');
      return;
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(root, { recursive: true, force: true });
  });
  function plugin() {
    return createSapilumeClinePlugin({
      bridgeEnvironment: {
        dataDir,
        installationIdPath,
        credentialReader: (service) => Promise.resolve(service.includes('agent-binding') ? BINDING_SECRET : BOOTSTRAP_CREDENTIAL),
        bridgeRequestId: () => 'cline-bridge-request',
      },
    });
  }
  function user(content: readonly { readonly type: string; readonly text?: string }[] = [{ type: 'text', text: 'private Cline prompt' }]) {
    return { id: 'user-1', role: 'user' as const, content, createdAt: 1_000 };
  }
  function diagnostics(): Record<string, unknown>[] {
    return readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('resolves the runtime identity only from explicit CLINE_HOME', () => {
    const clineHome = join(root, 'profile-a');
    const decoyHome = join(root, 'profile-b');
    const expectedPath = join(clineHome, 'plugins', CLINE_INSTALLATION_ID_FILENAME);
    const decoyPath = join(decoyHome, '.cline', 'plugins', CLINE_INSTALLATION_ID_FILENAME);
    mkdirSync(join(clineHome, 'plugins'), { recursive: true });
    mkdirSync(join(decoyHome, '.cline', 'plugins'), { recursive: true });
    writeFileSync(expectedPath, `${INSTALLATION_ID}\n`);
    writeFileSync(decoyPath, 'foreign-profile-b\n');

    const environment = defaultClinePluginBridgeEnvironment({
      ...process.env,
      CLINE_HOME: clineHome,
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      SAPILUME_DATA_DIR: dataDir,
    });

    expect(environment.installationIdPath).toBe(expectedPath);
    expect(readClineInstallationId(environment.installationIdPath)).toBe(INSTALLATION_ID);
    expect(readFileSync(decoyPath, 'utf8')).toBe('foreign-profile-b\n');
  });

  it('preflights before reading user text, captures with Cline identity, and injects Core Context only into the provider request', async () => {
    captureEligible = true;
    contextEligible = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    let contentReads = 0;
    const guardedUser = {
      id: 'user-1',
      role: 'user' as const,
      get content() {
        contentReads += 1;
        return [{ type: 'text', text: 'private Cline prompt' }] as const;
      },
      createdAt: 1_000,
    };
    const result = await extension.hooks.beforeModel({
      snapshot: { messages: [guardedUser] },
      request: { messages: [guardedUser] },
    });
    expect(contentReads).toBe(1);
    expect(calls.map((call) => call.path)).toEqual([
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
      '/internal/v2/connector/run-boundary',
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
      '/internal/v2/connector/context/replay',
      '/internal/v2/connector/context/handoff',
    ]);
    expect(JSON.stringify(calls[1]?.body)).not.toContain('private Cline prompt');
    expect(calls[3]?.body).toMatchObject({
      nativeSessionId: 'session-1',
      nativeTurnId: 'user-1',
      taskText: 'private Cline prompt',
    });
    expect(calls.at(-1)?.body).toMatchObject({
      nativeSessionId: 'session-1',
      nativeTurnId: 'user-1',
      runId: 'run-1',
      exposureId: 'exposure-1',
      handoff: 'REPORTED',
    });
    expect(result?.messages).toEqual([
      {
        id: 'sapilume-context-user-1',
        role: 'user',
        content: [{ type: 'text', text: 'frozen Cline Context' }],
        createdAt: expect.any(Number),
      },
      guardedUser,
    ]);
  });

  it.each(['rejected', 'unavailable'] as const)('does not reuse a cached Context when exact replay is %s on a tool continuation', async (outcome) => {
    contextEligible = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const message = user();
    const input = { snapshot: { messages: [message] }, request: { messages: [message] } };
    expect((await extension.hooks.beforeModel(input))?.messages[0]?.content).toEqual([{ type: 'text', text: 'frozen Cline Context' }]);
    contextReplayRejected = outcome === 'rejected';
    contextFails = outcome === 'unavailable';
    await expect(extension.hooks.beforeModel(input)).resolves.toBeUndefined();
  });
  it('keeps capture active when Context delivery fails', async () => {
    captureEligible = true;
    contextEligible = true;
    contextFails = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const message = user();

    await expect(extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } })).resolves.toBeUndefined();

    expect(calls.some((call) => call.path === '/internal/v2/connector/events')).toBe(true);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(diagnostics())).not.toContain('private Cline prompt');
  });

  it('keeps prepared Context and reports its handoff when capture delivery fails', async () => {
    captureEligible = true;
    contextEligible = true;
    eventFails = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const message = user();

    await expect(extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } })).resolves.toMatchObject({
      messages: [expect.objectContaining({ content: [{ type: 'text', text: 'frozen Cline Context' }] }), message],
    });

    expect(calls.at(-1)?.path).toBe('/internal/v2/connector/context/handoff');
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(diagnostics())).not.toContain('private Cline prompt');
  });

  if (process.platform === 'win32') {
    it.each(['denied', 'allowed', 'throws'] as const)('reads Cline terminal content only inside authorized capture: %s', async (mode) => {
      captureEligible = true;
      const extension = plugin();
      extension.setup(undefined, { session: { sessionId: 'session-1' } });
      const message = user();
      await extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });
      captureEligible = mode !== 'denied';
      let reads = 0;
      await expect(
        extension.hooks.afterRun({
          snapshot: { messages: [message] },
          result: {
            status: 'completed',
            get outputText() {
              reads += 1;
              if (mode !== 'allowed') throw new Error('private terminal getter failure');
              return 'terminal answer 中文';
            },
          },
        }),
      ).resolves.toBeUndefined();
      expect(reads).toBe(mode === 'denied' ? 0 : 1);
      const terminal = calls.flatMap(({ path, body }) =>
        path === '/internal/v2/connector/events' &&
        typeof body === 'object' &&
        body !== null &&
        'eventKind' in body &&
        body.eventKind === 'ASSISTANT_STOP_OBSERVED'
          ? [body]
          : [],
      );
      expect(terminal).toHaveLength(mode === 'allowed' ? 1 : 0);
      if (mode === 'allowed') expect(terminal[0]).toMatchObject({ payload: 'terminal answer 中文' });
      if (mode === 'throws') expect(diagnostics()).toEqual([expect.objectContaining({ errorCode: 'CLINE_ASSISTANT_CAPTURE_FAILED' })]);
    });
  }

  it.each(['completed', 'failed', 'aborted'] as const)(
    'ends the actual %s run once, ignoring synthetic reminders and intermediate model stops',
    async (status) => {
      captureEligible = true;
      const extension = plugin();
      extension.setup(undefined, { session: { sessionId: 'session-1' } });
      const human = user();
      const reminder = { ...user(), id: 'system-reminder', metadata: { userRunSpan: 0 }, content: [{ type: 'text', text: 'continue with completion tool' }] };
      await extension.hooks.beforeModel({ snapshot: { messages: [human] }, request: { messages: [human] } });
      await extension.hooks.beforeModel({ snapshot: { messages: [human, reminder] }, request: { messages: [human, reminder] } });
      expect('afterModel' in extension.hooks).toBe(false);
      const result = {
        status,
        get outputText() {
          if (status !== 'completed') throw new Error('failed output must not be captured');
          return 'completion tool final output';
        },
      };
      await extension.hooks.afterRun({ snapshot: { messages: [human, reminder] }, result });
      await extension.hooks.afterRun({ snapshot: { messages: [human, reminder] }, result });
      const events = calls.filter(({ path }) => path === '/internal/v2/connector/events').map(({ body }) => body);
      expect(events.filter((event) => (event as { eventKind: string }).eventKind === 'USER_PROMPT_SUBMITTED')).toHaveLength(1);
      expect(events.filter((event) => (event as { eventKind: string }).eventKind === 'ASSISTANT_STOP_OBSERVED')).toHaveLength(status === 'completed' ? 1 : 0);
      expect(JSON.stringify(events)).not.toContain('continue with completion tool');
      if (status !== 'completed')
        expect(diagnostics()).toContainEqual(expect.objectContaining({ errorCode: status === 'failed' ? 'CLINE_RUN_FAILED' : 'CLINE_RUN_ABORTED' }));
    },
  );

  it('records exact content-free gaps for rejected user and assistant events but not successful outcomes', async () => {
    captureEligible = true;
    eventOutcomes = ['STALE_AGENT_SESSION', 'CAPTURE_BACKPRESSURE', 'NO_CHANGE_IDEMPOTENT', 'ACCEPTED'];
    const message = user();

    const rejected = plugin();
    rejected.setup(undefined, { session: { sessionId: 'session-1' } });
    await rejected.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });
    await rejected.hooks.afterRun({ snapshot: { messages: [message] }, result: { status: 'completed', outputText: 'private Cline assistant answer' } });
    const successful = plugin();
    successful.setup(undefined, { session: { sessionId: 'session-2' } });
    await successful.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });
    await successful.hooks.afterRun({ snapshot: { messages: [message] }, result: { status: 'completed', outputText: 'private Cline assistant answer' } });

    const markers = diagnostics();
    expect(markers).toEqual([
      expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'STALE_AGENT_SESSION' }),
      expect.objectContaining({ eventKind: 'ASSISTANT_STOP_OBSERVED', errorCode: 'CAPTURE_BACKPRESSURE' }),
    ]);
    expect(JSON.stringify(markers)).not.toMatch(/private Cline prompt|private Cline assistant answer|session-1|user-1|assistant-1/u);
  });

  it('rejects a conflicting connector installation identity before content access and records one content-free binding gap', async () => {
    rejectBootstrapIdentity = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-drift' } });
    let contentReads = 0;
    const message = {
      id: 'user-drift',
      role: 'user' as const,
      get content() {
        contentReads += 1;
        return [{ type: 'text', text: 'private drifted Cline prompt' }] as const;
      },
      createdAt: 1_000,
    };

    await extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });

    expect(contentReads).toBe(0);
    expect(calls.map((call) => call.path)).toEqual(['/internal/v2/connector/bootstrap']);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'BINDING_CONFLICT' })]);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private drifted Cline prompt|session-drift|user-drift/u);
  });

  it('does not read denied user text or continue provider-only Context after revocation', async () => {
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    let contentReads = 0;
    const denied = {
      id: 'user-1',
      role: 'user' as const,
      get content() {
        contentReads += 1;
        return [{ type: 'text', text: 'never read' }] as const;
      },
      createdAt: 1_000,
    };
    await expect(extension.hooks.beforeModel({ snapshot: { messages: [denied] }, request: { messages: [denied] } })).resolves.toBeUndefined();
    expect(contentReads).toBe(0);
    captureEligible = true;
    contextEligible = true;
    const permitted = user();
    await expect(extension.hooks.beforeModel({ snapshot: { messages: [permitted] }, request: { messages: [permitted] } })).resolves.toMatchObject({
      messages: expect.any(Array),
    });
    contextEligible = false;
    await expect(extension.hooks.beforeModel({ snapshot: { messages: [permitted] }, request: { messages: [permitted] } })).resolves.toBeUndefined();
  });

  it('uses the native terminal stop and public SessionShutdown payload without a second lifecycle owner', async () => {
    captureEligible = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const message = user();
    await extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });
    await extension.hooks.afterRun({ snapshot: { messages: [message] }, result: { status: 'completed', outputText: 'native terminal answer' } });
    await expect(
      handleClineSessionShutdown(
        { sessionContext: { rootSessionId: 'session-1' }, reason: 'native shutdown' },
        {
          dataDir,
          installationIdPath,
          credentialReader: (service) => Promise.resolve(service.includes('agent-binding') ? BINDING_SECRET : BOOTSTRAP_CREDENTIAL),
          bridgeRequestId: () => 'shutdown-request',
        },
      ),
    ).resolves.toBe('SESSION_ENDED');
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events').map((call) => call.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeTurnId: 'user-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          payload: 'native terminal answer',
        }),
      ]),
    );
    expect(calls.at(-1)?.path).toBe('/internal/v2/connector/session-ended');
  });

  it('keeps the original user turn across a native tool result before the terminal answer', async () => {
    captureEligible = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const prompt = user();
    const toolCall = {
      id: 'assistant-tool',
      role: 'assistant' as const,
      content: [{ type: 'tool-call' }],
      createdAt: 2_000,
    };
    const toolResult = {
      id: 'tool-result-1',
      role: 'tool' as const,
      content: [{ type: 'tool-result' }],
      createdAt: 3_000,
    };
    await extension.hooks.beforeModel({ snapshot: { messages: [prompt] }, request: { messages: [prompt] } });
    expect('afterModel' in extension.hooks).toBe(false);
    await extension.hooks.beforeModel({
      snapshot: { messages: [prompt, toolCall, toolResult] },
      request: { messages: [prompt, toolCall, toolResult] },
    });
    await extension.hooks.afterRun({
      snapshot: { messages: [prompt, toolCall, toolResult] },
      result: { status: 'completed', outputText: 'native terminal answer' },
    });
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events').map((call) => call.body)).toEqual([
      expect.objectContaining({ nativeTurnId: 'user-1', eventKind: 'USER_PROMPT_SUBMITTED' }),
      expect.objectContaining({ nativeTurnId: 'user-1', eventKind: 'ASSISTANT_STOP_OBSERVED', payload: 'native terminal answer' }),
    ]);
    expect(
      calls.filter((call) => call.path === '/internal/v2/connector/preflight').map((call) => (call.body as { nativeTurnId: string }).nativeTurnId),
    ).toEqual(['user-1', 'user-1']);
  });

  it('does not attribute an invalid latest user message to an earlier turn', async () => {
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const messages = [user(), { ...user(), id: '-invalid-latest' }];
    await extension.hooks.beforeModel({ snapshot: { messages }, request: { messages } });
    expect(calls).toEqual([]);
  });

  it.each([
    ['null', null],
    ['array', []],
    ['string', 'x'],
    ['number', 1],
    ['missing rootSessionId', { sessionContext: {} }],
    ['invalid rootSessionId', { sessionContext: { rootSessionId: '-private-session' } }],
  ] as const)('records one typed content-free gap for invalid SessionShutdown shape: %s', async (_label, input) => {
    await expect(handleClineSessionShutdown(input, { dataDir, installationIdPath, bridgeRequestId: () => 'invalid-shutdown' })).resolves.toBe('GAP_RECORDED');
    expect(calls).toEqual([]);
    const markers = diagnostics();
    expect(markers).toEqual([
      expect.objectContaining({ agentType: 'cline', source: 'cline-native-plugin', eventKind: 'SESSION_ENDED', errorCode: 'CLINE_SESSION_SHUTDOWN_INVALID' }),
    ]);
    expect(markers[0]).not.toHaveProperty('payload');
    expect(markers[0]).not.toHaveProperty('nativeSessionId');
    expect(JSON.stringify(markers)).not.toContain('private-session');
  });

  it('does not parse or send an oversized SessionShutdown payload', async () => {
    await expect(
      handleClineSessionShutdownPayload('x'.repeat(CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES + 1), {
        dataDir,
        installationIdPath,
        credentialReader: () => Promise.resolve(BOOTSTRAP_CREDENTIAL),
        bridgeRequestId: () => 'oversized-shutdown',
      }),
    ).resolves.toBe('GAP_RECORDED');
    expect(calls).toEqual([]);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'SESSION_ENDED', errorCode: 'CLINE_SESSION_SHUTDOWN_PAYLOAD_TOO_LARGE' })]);
  });

  it('fails closed for unavailable native identity and missing visible text', async () => {
    const extension = plugin();
    const request = { messages: [user()] };
    await expect(extension.hooks.beforeModel({ snapshot: { messages: [user()] }, request })).resolves.toBeUndefined();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    await expect(
      extension.hooks.beforeModel({
        snapshot: { messages: [{ ...user(), content: [{ type: 'tool' }, { type: 'text' }] }] },
        request,
      }),
    ).resolves.toBeUndefined();
    writeFileSync(installationIdPath, 'not-an-installation-id\n');
    await expect(extension.hooks.beforeModel({ snapshot: { messages: [user()] }, request })).resolves.toBeUndefined();
    expect(() => readClineInstallationId(installationIdPath)).toThrow('Cline plugin installation identity is invalid');
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toEqual([]);
  });

  it('records one typed gap and a failure outcome for malformed SessionShutdown JSON', async () => {
    await expect(
      handleClineSessionShutdownPayload('{', {
        dataDir,
        installationIdPath,
        bridgeRequestId: () => 'invalid-json',
      }),
    ).resolves.toBe('GAP_RECORDED');
    expect(calls).toEqual([]);
    expect(diagnostics()).toEqual([expect.objectContaining({ eventKind: 'SESSION_ENDED', errorCode: 'CLINE_SESSION_SHUTDOWN_INVALID' })]);
  });

  it('requires a snapshot-native user turn and discards non-terminal or opaque assistant output', async () => {
    captureEligible = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    const message = user();
    await expect(
      extension.hooks.beforeModel({
        snapshot: { messages: [{ ...message, role: 'tool' }] },
        request: { messages: [message] },
      }),
    ).resolves.toBeUndefined();
    await extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });
    expect('afterModel' in extension.hooks).toBe(false);
    await extension.hooks.afterRun({ snapshot: { messages: [message] }, result: { status: 'completed', outputText: '' } });
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(1);
  });

  it('bounds live native turns instead of growing a second session owner', async () => {
    captureEligible = true;
    const extension = plugin();
    extension.setup(undefined, { session: { sessionId: 'session-1' } });
    for (let index = 0; index < 64; index += 1) {
      const message = {
        id: `user-${index}`,
        role: 'user' as const,
        content: [{ type: 'text', text: `prompt ${index}` }],
        createdAt: index,
      };
      await extension.hooks.beforeModel({ snapshot: { messages: [message] }, request: { messages: [message] } });
    }
    const overflow = {
      id: 'user-overflow',
      role: 'user' as const,
      content: [{ type: 'text', text: 'must not enter an unbounded map' }],
      createdAt: 65,
    };
    await expect(extension.hooks.beforeModel({ snapshot: { messages: [overflow] }, request: { messages: [overflow] } })).resolves.toBeUndefined();
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toHaveLength(64);
  });
});
