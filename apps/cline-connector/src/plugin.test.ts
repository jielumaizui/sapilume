import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import {
  CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES,
  createSapilumeClinePlugin,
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
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'CONNECTED',
              reasonCode: null,
              bindingKeychainAccount: 'binding-account',
              sessionGeneration: 1,
              preference: 'enabled',
            }),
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
        if (request.url === '/internal/v2/connector/context') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'PREPARED',
              contextText: 'frozen Cline Context',
              contextPackIdentity: 'pack-1',
              runId: 'run-1',
              explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: ['INCLUDED'] },
            }),
          );
          return;
        }
        if (request.url === '/internal/v2/connector/events') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'ACCEPTED',
              inboxId: 'inbox-1',
              stopCycle: null,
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
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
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
      '/internal/v2/connector/context',
      '/internal/v2/connector/events',
      '/internal/v2/connector/bootstrap',
      '/internal/v2/connector/preflight',
    ]);
    expect(JSON.stringify(calls[1]?.body)).not.toContain('private Cline prompt');
    expect(calls[2]?.body).toMatchObject({
      nativeSessionId: 'session-1',
      nativeTurnId: 'user-1',
      taskText: 'private Cline prompt',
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
    await extension.hooks.afterModel({
      snapshot: { messages: [message] },
      assistantMessage: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'native terminal answer' }],
        createdAt: 2_000,
      },
      finishReason: 'stop',
    });
    await handleClineSessionShutdown(
      { sessionContext: { rootSessionId: 'session-1' }, reason: 'native shutdown' },
      {
        dataDir,
        installationIdPath,
        credentialReader: (service) => Promise.resolve(service.includes('agent-binding') ? BINDING_SECRET : BOOTSTRAP_CREDENTIAL),
        bridgeRequestId: () => 'shutdown-request',
      },
    );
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

  it('does not parse or send an oversized SessionShutdown payload', async () => {
    await handleClineSessionShutdownPayload('x'.repeat(CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES + 1), {
      dataDir,
      installationIdPath,
      credentialReader: () => Promise.resolve(BOOTSTRAP_CREDENTIAL),
      bridgeRequestId: () => 'oversized-shutdown',
    });
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toEqual([]);
  });

  it('fails closed for unavailable native identity, missing visible text, and malformed shutdown input', async () => {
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
    await handleClineSessionShutdown(null, { dataDir, installationIdPath, bridgeRequestId: () => 'invalid-shutdown' });
    await handleClineSessionShutdownPayload('{', {
      dataDir,
      installationIdPath,
      bridgeRequestId: () => 'invalid-json',
    });
    expect(calls.filter((call) => call.path === '/internal/v2/connector/events')).toEqual([]);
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
    await extension.hooks.afterModel({
      snapshot: { messages: [message] },
      assistantMessage: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'ignored non-terminal answer' }],
        createdAt: 2_000,
      },
      finishReason: 'length',
    });
    await extension.hooks.afterModel({
      snapshot: { messages: [message] },
      assistantMessage: { id: 'assistant-1', role: 'assistant', content: [{ type: 'tool' }], createdAt: 2_000 },
      finishReason: 'stop',
    });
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
