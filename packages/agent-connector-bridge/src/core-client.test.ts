import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  defaultConnectorDataDir,
  defaultCredentialReader,
  readConnectorRuntimeDescriptor,
  readWindowsCredentialManagerCredential,
  verifiedLoopbackJson,
  withDesktopCoreAvailability,
  withWindowsCoreStart,
} from './core-client.js';

interface ReceivedCoreRequest {
  readonly path: string;
  readonly method: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly socket: unknown;
}

describe('AgentConnectorCoreClient runtime descriptor boundary', () => {
  const directories: string[] = [];
  const servers: Server[] = [];

  describe('Shared verified loopback transport', () => {
    it('sends the sensitive body on exactly the health-verified connection', async () => {
      const requests: { path: string; socket: unknown; body: string; credential: string | undefined }[] = [];
      let connections = 0;
      const server = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        request.on('end', () => {
          requests.push({ path: request.url!, socket: request.socket, body, credential: request.headers['x-test-secret'] as string | undefined });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: 'same-runtime' } : { accepted: true }));
        });
      });
      server.on('connection', () => {
        connections += 1;
      });
      servers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
      });
      const prepare = vi.fn(async () => ({ method: 'POST', path: '/sensitive', headers: { 'x-test-secret': 'isolated-secret' }, body: 'isolated-body' }));
      await expect(verifiedLoopbackJson({ port: (server.address() as AddressInfo).port, runtimeId: 'same-runtime', prepare })).resolves.toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(connections).toBe(1);
      expect(requests.map(({ path }) => path)).toEqual(['/health/live', '/sensitive']);
      expect(requests[0]!.socket).toBe(requests[1]!.socket);
      expect(requests[0]!.credential).toBeUndefined();
      expect(requests[0]!.body).toBe('');
      expect(requests[1]).toMatchObject({ credential: 'isolated-secret', body: 'isolated-body' });
    });

    it('isolates concurrent verified exchanges and their credentials', async () => {
      const bySocket = new Map<unknown, string[]>();
      const server = createServer((request, response) => {
        request.resume();
        const requests = bySocket.get(request.socket) ?? [];
        requests.push(request.url === '/health/live' ? 'health' : `${request.url}:${String(request.headers['x-test-secret'])}`);
        bySocket.set(request.socket, requests);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: 'concurrent-runtime' } : { accepted: true }));
      });
      servers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
      });
      const results = await Promise.allSettled(
        ['a', 'b'].map((id) =>
          verifiedLoopbackJson({
            port: (server.address() as AddressInfo).port,
            runtimeId: 'concurrent-runtime',
            prepare: async () => ({ method: 'POST', path: `/${id}`, headers: { 'x-test-secret': `isolated-${id}` } }),
          }),
        ),
      );
      for (const result of results) expect(result).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
      expect(bySocket.size).toBe(2);
      expect([...bySocket.values()].sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([
        ['health', '/a:isolated-a'],
        ['health', '/b:isolated-b'],
      ]);
    });

    it('does not replace a connection when health explicitly closes it', async () => {
      const paths: string[] = [];
      let connections = 0;
      const server = createServer((request, response) => {
        paths.push(request.url!);
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: 'closing-runtime' }));
      });
      server.on('connection', () => {
        connections += 1;
      });
      servers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
      });
      await expect(
        verifiedLoopbackJson({
          port: (server.address() as AddressInfo).port,
          runtimeId: 'closing-runtime',
          prepare: async () => ({ method: 'POST', path: '/sensitive', headers: { 'x-test-secret': 'isolated-secret' }, body: 'isolated-body' }),
        }),
      ).rejects.toBeInstanceOf(CoreClientError);
      expect(paths).toEqual(['/health/live']);
      expect(connections).toBe(1);
    });

    it('keeps the total deadline while credential preparation is pending and cannot send after expiry', async () => {
      const { port, calls } = await serveCoreResponses(() => ({ status: 200, body: JSON.stringify({ status: 'ok', runtimeId: 'deadline-runtime' }) }));
      let release!: () => void;
      const pending = new Promise<void>((resolvePending) => {
        release = resolvePending;
      });
      let preparation: Promise<{ method: string; path: string; headers: Record<string, string> }> | undefined;
      const prepare = vi.fn(() => {
        preparation = pending.then(() => ({ method: 'POST', path: '/sensitive', headers: { 'x-test-secret': 'isolated-secret' } }));
        return preparation;
      });
      try {
        await expect(verifiedLoopbackJson({ port, runtimeId: 'deadline-runtime', timeoutMs: 500, prepare })).rejects.toMatchObject({
          code: 'CORE_UNREACHABLE',
        });
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(calls()).toBe(1);
      } finally {
        release();
        await preparation;
      }
      // The transport's continuation runs before this check; late preparation
      // must observe the expired exchange instead of opening another socket.
      expect(calls()).toBe(1);
    });

    it.each(['health', 'sensitive'] as const)('rejects a truncated %s response and closes its connection', async (stage) => {
      let connectionClosed: Promise<void> | undefined;
      const server = createServer((request, response) => {
        request.resume();
        const isHealth = request.url === '/health/live';
        const body = JSON.stringify(isHealth ? { status: 'ok', runtimeId: 'truncated-runtime' } : { accepted: true });
        const truncate = isHealth === (stage === 'health');
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body) + (truncate ? 10 : 0)),
          ...(truncate ? { connection: 'close' } : {}),
        });
        response.end(body);
      });
      server.on('connection', (socket) => {
        connectionClosed = new Promise<void>((resolveClose) => socket.once('close', () => resolveClose()));
      });
      servers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
      });
      const prepare = vi.fn(async () => ({ method: 'POST', path: '/sensitive', headers: { 'x-test-secret': 'isolated-secret' } }));
      await expect(verifiedLoopbackJson({ port: (server.address() as AddressInfo).port, runtimeId: 'truncated-runtime', prepare })).rejects.toBeInstanceOf(
        CoreClientError,
      );
      expect(prepare).toHaveBeenCalledTimes(stage === 'health' ? 0 : 1);
      expect(connectionClosed).toBeDefined();
      let closeDeadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          connectionClosed,
          new Promise<never>((_resolve, reject) => {
            closeDeadline = setTimeout(() => reject(new Error('TEST_SERVER_CONNECTION_CLOSE_UNCONFIRMED')), 1_000);
          }),
        ]);
      } finally {
        clearTimeout(closeDeadline);
      }
    });

    it.each(['health', 'sensitive'] as const)('bounds the %s response without retaining excess bytes', async (stage) => {
      const { port } = await serveCoreResponses((path) => ({
        status: 200,
        body:
          (path === '/health/live') === (stage === 'health')
            ? JSON.stringify('x'.repeat(1024))
            : JSON.stringify({ status: 'ok', runtimeId: 'bounded-runtime' }),
      }));
      const prepare = vi.fn(async () => ({ method: 'POST', path: '/sensitive', headers: {} }));
      await expect(verifiedLoopbackJson({ port, runtimeId: 'bounded-runtime', maxResponseBytes: 128, prepare })).rejects.toMatchObject({
        code: 'CORE_RESPONSE_TOO_LARGE',
      });
      expect(prepare).toHaveBeenCalledTimes(stage === 'health' ? 0 : 1);
    });

    it.each(['not-json', JSON.stringify({ status: 'ok', runtimeId: 'foreign-runtime' })])(
      'rejects unverified health before preparing credentials: %s',
      async (healthBody) => {
        const { port, calls } = await serveCoreResponses(() => ({ status: 200, body: healthBody }));
        const prepare = vi.fn(async () => ({ method: 'POST', path: '/sensitive', headers: { 'x-test-secret': 'isolated-secret' } }));
        await expect(verifiedLoopbackJson({ port, runtimeId: 'expected-runtime', prepare })).rejects.toMatchObject({
          code: 'CORE_RUNTIME_IDENTITY_MISMATCH',
        });
        expect(prepare).not.toHaveBeenCalled();
        expect(calls()).toBe(1);
      },
    );

    it('never sends a retained bootstrap secret to a replacement listener on the original port', async () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-takeover-'));
      directories.push(dataDir);
      const secret = 'isolated-bootstrap-secret-that-must-not-reach-replacement';
      const original = createServer((request, response) => {
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: 'original-runtime' }));
      });
      servers.push(original);
      await new Promise<void>((resolveListen, rejectListen) => {
        if (process.platform === 'win32') original.once('error', rejectListen);
        original.listen(0, '127.0.0.1', () => {
          if (process.platform === 'win32') original.off('error', rejectListen);
          resolveListen();
        });
      });
      const port = (original.address() as AddressInfo).port;
      writeFileSync(
        join(dataDir, RUNTIME_DESCRIPTOR_FILENAME),
        JSON.stringify({
          schemaVersion: 2,
          runtimeId: 'original-runtime',
          installationId: 'test-installation',
          bootstrapCredentialAccount: 'test-account',
          pid: process.pid,
          parentPid: process.ppid,
          port,
          canonicalUrl: `http://sapilume.test:${port}/`,
          startedAtMs: 0,
        }),
      );
      const client = await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => secret, platform: 'win32' });
      await new Promise<void>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => rejectClose(new Error('original fixture server did not close')), 2_000);
        original.close((error) => {
          clearTimeout(timer);
          if (error === undefined) resolveClose();
          else rejectClose(error);
        });
        original.closeAllConnections();
      });
      servers.splice(servers.indexOf(original), 1);
      const received: string[] = [];
      const replacement = createServer((request, response) => {
        received.push(JSON.stringify(request.rawHeaders));
        request.on('data', (chunk: Buffer) => received.push(chunk.toString('utf8')));
        request.on('end', () => {
          response.writeHead(request.url === '/health/live' ? 200 : 401, { 'content-type': 'application/json', connection: 'close' });
          response.end(
            JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: 'replacement-runtime' } : { error: { code: 'UNAUTHORIZED' } }),
          );
        });
      });
      servers.push(replacement);
      await new Promise<void>((resolveListen, rejectListen) => {
        if (process.platform === 'win32') replacement.once('error', rejectListen);
        replacement.listen(port, '127.0.0.1', () => {
          if (process.platform === 'win32') replacement.off('error', rejectListen);
          resolveListen();
        });
      });
      await expect(client.status('codex')).rejects.toBeInstanceOf(CoreClientError);
      expect(received.join('\n')).not.toContain(secret);
      expect(received.join('\n')).not.toContain('x-sapilume-connector-bootstrap');
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (process.platform === 'win32') {
      const failures: unknown[] = [];
      for (const cleanup of [
        ...servers.splice(0).map((server) => async () => {
          if (!server.listening) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await new Promise<void>((resolve, reject) => {
              timer = setTimeout(() => reject(new Error('Core client fixture server did not close')), 2_000);
              server.close((error) => (error === undefined ? resolve() : reject(error)));
              server.closeAllConnections();
            });
          } finally {
            clearTimeout(timer);
          }
        }),
        ...directories.splice(0).map((directory) => () => rmSync(directory, { recursive: true, force: true })),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Core client fixture cleanup failed');
      return;
    }
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Exact requests are observed on real loopback sockets on both platforms.
  async function serveCoreResponses(
    responder: (path: string) => { readonly status: number; readonly body: string } | null,
  ): Promise<{ readonly port: number; readonly calls: () => number; readonly requests: readonly ReceivedCoreRequest[] }> {
    let calls = 0;
    const requests: ReceivedCoreRequest[] = [];
    const server = createServer((request, response) => {
      calls += 1;
      const chunks: Buffer[] = [];
      let bytes = 0;
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) request.destroy();
        else chunks.push(chunk);
      });
      request.on('end', () => {
        requests.push({
          socket: request.socket,
          path: request.url ?? '',
          method: request.method,
          headers: { ...request.headers },
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const answered = responder((request.url ?? '').split('?')[0] ?? '');
        if (answered === null) return;
        response.writeHead(answered.status, { 'content-type': 'application/json' });
        response.end(answered.body);
      });
    });
    servers.push(server);
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') server.off('error', rejectListen);
        resolveListen();
      });
    });
    return { port: (server.address() as AddressInfo).port, calls: () => calls, requests };
  }

  function publishWakeDescriptor(dataDir: string, runtimeId: string, port: number): void {
    writeFileSync(
      join(dataDir, RUNTIME_DESCRIPTOR_FILENAME),
      JSON.stringify({
        schemaVersion: 2,
        runtimeId,
        installationId: 'test-installation',
        bootstrapCredentialAccount: 'test-account',
        pid: process.pid,
        port,
        canonicalUrl: `http://127.0.0.1:${port}/`,
        startedAtMs: 0,
      }),
    );
  }

  it('rejects a symlinked descriptor before it can contact another runtime', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const target = join(dataDir, 'foreign-runtime.json');
    const served = await serveCoreResponses(() => ({ status: 200, body: JSON.stringify({ status: 'ok', runtimeId: 'foreign' }) }));
    writeFileSync(
      target,
      JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'foreign',
        installationId: 'synthetic',
        bootstrapCredentialAccount: 'synthetic',
        pid: process.pid,
        port: served.port,
        canonicalUrl: `http://127.0.0.1:${served.port}/`,
        startedAtMs: 1,
      }),
    );
    symlinkSync(target, join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
    const credentialReader = vi.fn();

    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader })).rejects.toMatchObject({
      code: 'CORE_RUNTIME_DESCRIPTOR_UNREADABLE',
    } satisfies Partial<CoreClientError>);
    expect(credentialReader).not.toHaveBeenCalled();
    expect(served.calls()).toBe(0);
  });

  it('starts only the existing Windows task and accepts its fresh runtime descriptor', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const runtimeId = 'started-by-windows-task';
    const served = await serveCoreResponses(() => ({ status: 200, body: JSON.stringify({ status: 'ok', runtimeId }) }));
    const activateExisting = vi.fn(async () => {
      publishWakeDescriptor(dataDir, runtimeId, served.port);
      return true;
    });
    let operationCalls = 0;

    await expect(
      withWindowsCoreStart(
        { dataDir },
        async () => {
          operationCalls += 1;
          await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) });
          return 'connected-after-task-start';
        },
        { activateExisting },
      ),
    ).resolves.toBe('connected-after-task-start');

    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(operationCalls).toBe(2);
  });

  it('waits for the matching Core HTTP listener when its descriptor has already been published', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const runtimeId = 'starting-existing-core';
    let observations = 0;
    const served = await serveCoreResponses(() => {
      observations += 1;
      return observations <= 2 ? { status: 503, body: '{}' } : { status: 200, body: JSON.stringify({ status: 'ok', runtimeId }) };
    });
    publishWakeDescriptor(dataDir, runtimeId, served.port);
    const activateExisting = vi.fn(async () => true);
    const business = vi.fn();
    await expect(
      withWindowsCoreStart(
        { dataDir },
        async () => {
          await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) });
          business();
          return 'ready';
        },
        { activateExisting },
      ),
    ).resolves.toBe('ready');
    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(business).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('does not wake or replay a business operation that lost its transport after discovery', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const runtimeId = 'running-core';
    const served = await serveCoreResponses((path) => (path === '/health/live' ? { status: 200, body: JSON.stringify({ status: 'ok', runtimeId }) } : null));
    publishWakeDescriptor(dataDir, runtimeId, served.port);
    const operation = vi.fn(async () => {
      const client = await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) });
      return client.extensionPost('/internal/v2/fixture-write', { observationId: 'test' }, { kind: 'bootstrap' }, { name: 'x-test-extension', version: 1 });
    });
    const activateExisting = vi.fn(async () => false);
    await expect(withWindowsCoreStart({ dataDir }, operation, { activateExisting })).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
    expect(activateExisting).not.toHaveBeenCalled();
    expect(operation).toHaveBeenCalledTimes(1);
    expect(served.requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
  });

  it.each([
    ['credential', 'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING'],
    ['403 business', 'TEST_CORE_REJECTED'],
    ['schema', 'CORE_RESPONSE_INVALID'],
  ])('calls the business operation once after a fresh runtime and preserves a stable %s error', async (_kind, code) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const runtimeId = 'fresh-runtime';
    const served = await serveCoreResponses(() => ({ status: 200, body: JSON.stringify({ status: 'ok', runtimeId }) }));
    const activateExisting = vi.fn(async () => {
      publishWakeDescriptor(dataDir, runtimeId, served.port);
      return true;
    });
    const stableFailure = new CoreClientError(code, `${_kind} failure`);
    let availabilityCalls = 0;
    let businessCalls = 0;

    await expect(
      withWindowsCoreStart(
        { dataDir },
        async () => {
          availabilityCalls += 1;
          await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) });
          businessCalls += 1;
          throw stableFailure;
        },
        { activateExisting },
      ),
    ).rejects.toBe(stableFailure);

    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(availabilityCalls).toBe(2);
    expect(businessCalls).toBe(1);
  });

  it('does not retry through another owner when the Windows task is absent', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const activateExisting = vi.fn(async () => false);
    const operation = vi.fn(() => AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => null }));

    await expect(withWindowsCoreStart({ dataDir }, operation, { activateExisting })).rejects.toMatchObject({
      code: 'CORE_WINDOWS_TASK_MISSING',
    } satisfies Partial<CoreClientError>);

    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('uses one verified runtime and the exact auth/schema for every shared client operation', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const responses = new Map<string, unknown>([
      ['/health/live', { status: 'ok', runtimeId: 'runtime-1' }],
      [
        '/internal/v2/connector/status/codex',
        {
          contractVersion: 17,
          agentType: 'codex',
          registration: null,
          state: null,
          reasonCode: null,
          binding: 'missing',
          sessionGeneration: null,
        },
      ],
      [
        '/internal/v2/connector/bootstrap',
        {
          contractVersion: 17,
          outcome: 'CONNECTED',
          reasonCode: null,
          bindingKeychainAccount: 'account',
          sessionGeneration: 1,
          preference: 'enabled',
        },
      ],
      ['/internal/v2/connector/session-ended', { contractVersion: 17, outcome: 'ENDED' }],
      [
        '/internal/v2/connector/preflight',
        {
          contractVersion: 17,
          outcome: 'ELIGIBLE',
          captureEligible: true,
          contextEligible: false,
          captureGeneration: 1,
          contextGeneration: null,
          deletionGeneration: 0,
          userAction: null,
        },
      ],
      [
        '/internal/v2/connector/events',
        {
          contractVersion: 17,
          outcome: 'ACCEPTED',
          inboxId: 'inbox',
          stopCycle: null,
        },
      ],
      [
        '/internal/v2/connector/context',
        {
          contractVersion: 17,
          outcome: 'TIMEOUT',
          contextText: null,
          contextPackIdentity: null,
          runId: null,
          exposureId: null,
          explanationSummary: null,
        },
      ],
      [
        '/internal/v2/connector/context/replay',
        {
          contractVersion: 17,
          outcome: 'TIMEOUT',
          contextText: null,
          contextPackIdentity: null,
          runId: null,
          exposureId: null,
          explanationSummary: null,
        },
      ],
      ['/internal/v2/connector/run-boundary', { contractVersion: 17, outcome: 'RECORDED', runId: 'run-1', state: 'OPEN' }],
      ['/internal/v2/connector/context/handoff', { contractVersion: 17, outcome: 'RECORDED', handoff: 'REPORTED' }],
      [
        '/internal/v2/connector/context/request',
        {
          contractVersion: 17,
          outcome: 'TIMEOUT',
          contextText: null,
          contextPackIdentity: null,
          runId: null,
          exposureId: null,
          explanationSummary: null,
          detailCode: 'TIMEOUT',
        },
      ],
      [
        '/internal/v2/connector/capability',
        {
          contractVersion: 17,
          outcome: 'UNSUPPORTED',
          detailCode: null,
          requestId: null,
          executionId: null,
          problemId: null,
          revision: null,
          result: null,
          renderedText: null,
        },
      ],
      ['/internal/v2/agents/codex/session-end-watch', { extension: 'ok' }],
      ['/internal/v2/agents/codex/cognition/command', { extension: 'ok' }],
      ['/internal/v2/agents/codex/cognition/status', { extension: 'ok' }],
      ['/extension', { extension: 'ok' }],
    ]);
    const loopback = await serveCoreResponses((path) => {
      const body = responses.get(path);
      return { status: body === undefined ? 404 : 200, body: JSON.stringify(body) };
    });
    const port = loopback.port;
    writeFileSync(
      join(dataDir, RUNTIME_DESCRIPTOR_FILENAME),
      JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'runtime-1',
        installationId: 'installation-1',
        bootstrapCredentialAccount: 'bootstrap-account',
        pid: process.pid,
        port,
        canonicalUrl: `http://127.0.0.1:${port}/`,
        startedAtMs: 1,
      }),
    );
    const credentialReader = vi.fn(async () => 'x'.repeat(32));
    const client = await AgentConnectorCoreClient.connect({ dataDir, credentialReader });
    expect(await client.status('codex')).toMatchObject({ binding: 'missing' });
    expect(await client.bootstrap({} as never)).toMatchObject({ outcome: 'CONNECTED' });
    expect(await client.sessionEnded({} as never)).toMatchObject({ outcome: 'ENDED' });
    expect(await client.preflight({} as never, 'binding-secret')).toMatchObject({ outcome: 'ELIGIBLE' });
    expect(await client.event({} as never, 'binding-secret')).toMatchObject({ outcome: 'ACCEPTED' });
    expect(await client.deliverContext({} as never, 'binding-secret')).toMatchObject({ outcome: 'TIMEOUT' });
    expect(await client.replayContext({} as never, 'binding-secret')).toMatchObject({ outcome: 'TIMEOUT' });
    expect(await client.observeRunBoundary({} as never, 'binding-secret')).toMatchObject({ outcome: 'RECORDED' });
    expect(await client.reportContextHandoff({} as never, 'binding-secret')).toMatchObject({ outcome: 'RECORDED' });
    await expect(
      client.extensionPost(
        '/extension',
        {},
        { kind: 'bootstrap' },
        {
          name: 'x-sapilume-extension',
          version: 1,
        },
      ),
    ).resolves.toEqual({ extension: 'ok' });
    expect(await client.requestRunContext({} as never, 'binding-secret')).toMatchObject({ outcome: 'TIMEOUT' });
    expect(await client.exchangeCapability({} as never, 'binding-secret')).toMatchObject({ outcome: 'UNSUPPORTED' });
    for (const path of [
      '/internal/v2/agents/codex/session-end-watch',
      '/internal/v2/agents/codex/cognition/command',
      '/internal/v2/agents/codex/cognition/status',
    ]) {
      await expect(
        client.extensionPost(path, {}, path.endsWith('session-end-watch') ? { kind: 'bootstrap' } : { kind: 'binding', bindingSecret: 'binding-secret' }, {
          name: 'x-sapilume-codex-extension-version',
          version: 1,
        }),
      ).resolves.toEqual({ extension: 'ok' });
    }
    expect(credentialReader).toHaveBeenCalledWith(expect.any(String), 'bootstrap-account');
    const operations = [
      ['/internal/v2/connector/status/codex', 'GET', 'bootstrap'],
      ['/internal/v2/connector/bootstrap', 'POST', 'bootstrap'],
      ['/internal/v2/connector/session-ended', 'POST', 'bootstrap'],
      ['/internal/v2/connector/preflight', 'POST', 'binding'],
      ['/internal/v2/connector/events', 'POST', 'binding'],
      ['/internal/v2/connector/context', 'POST', 'binding'],
      ['/internal/v2/connector/context/replay', 'POST', 'binding'],
      ['/internal/v2/connector/run-boundary', 'POST', 'binding'],
      ['/internal/v2/connector/context/handoff', 'POST', 'binding'],
      ['/extension', 'POST', 'bootstrap'],
      ['/internal/v2/connector/context/request', 'POST', 'binding'],
      ['/internal/v2/connector/capability', 'POST', 'binding'],
      ['/internal/v2/agents/codex/session-end-watch', 'POST', 'bootstrap'],
      ['/internal/v2/agents/codex/cognition/command', 'POST', 'binding'],
      ['/internal/v2/agents/codex/cognition/status', 'POST', 'binding'],
    ] as const;
    const requests = loopback.requests;
    expect(requests.map((request) => request.path)).toEqual(['/health/live', ...operations.flatMap(([path]) => ['/health/live', path])]);
    expect(loopback.calls()).toBe(requests.length);
    for (const health of requests.filter((request) => request.path === '/health/live')) {
      expect(health.method).toBe('GET');
      expect(health.body).toBe('');
      expect(Object.keys(health.headers).filter((name) => name.startsWith('x-sapilume-'))).toEqual([]);
    }
    for (const [index, [path, method, auth]] of operations.entries()) {
      const request = requests[2 + index * 2]!;
      expect(request.socket).toBe(requests[1 + index * 2]!.socket);
      expect(request.path).toBe(path);
      expect(request.method).toBe(method);
      expect(request.body).toBe(method === 'POST' ? '{}' : '');
      expect(request.headers['content-type']).toBe(method === 'POST' ? 'application/json' : undefined);
      const authName = auth === 'bootstrap' ? 'x-sapilume-connector-bootstrap' : 'x-sapilume-agent-binding';
      const versionName = path.startsWith('/internal/v2/agents/codex/')
        ? 'x-sapilume-codex-extension-version'
        : path === '/extension'
          ? 'x-sapilume-extension'
          : 'x-sapilume-contract-version';
      expect(Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith('x-sapilume-')))).toEqual({
        [authName]: auth === 'bootstrap' ? 'x'.repeat(32) : 'binding-secret',
        [versionName]: versionName === 'x-sapilume-contract-version' ? String(AGENT_CONNECTOR_CONTRACT_VERSION) : '1',
      });
    }
  });

  it('fails closed for malformed descriptors, oversized responses and credential errors', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    expect(() => readConnectorRuntimeDescriptor(dataDir)).toThrow(/No running Sapilume core/u);
    writeFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), '{}');
    expect(() => readConnectorRuntimeDescriptor(dataDir)).toThrow(/malformed/u);
    const descriptor = {
      schemaVersion: 2,
      runtimeId: 'runtime-1',
      installationId: 'installation-1',
      bootstrapCredentialAccount: 'account',
      pid: process.pid,
      port: 23_117,
      canonicalUrl: 'http://127.0.0.1:23117/',
      startedAtMs: 1,
    };
    const served = await serveCoreResponses(() => ({ status: 200, body: 'x'.repeat(300_000) }));
    descriptor.port = served.port;
    descriptor.canonicalUrl = `http://127.0.0.1:${served.port}/`;
    writeFileSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME), JSON.stringify(descriptor));
    await expect(
      AgentConnectorCoreClient.connect({
        dataDir,
        credentialReader: async () => 'x'.repeat(32),
      }),
    ).rejects.toMatchObject({ code: 'CORE_RESPONSE_TOO_LARGE' });
    await expect(
      readWindowsCredentialManagerCredential('service', 'account', {
        read: () => {
          throw new Error('denied');
        },
      }),
    ).rejects.toMatchObject({ code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE' });
  });

  it('covers the Windows credential, runtime identity and Core rejection boundaries', async () => {
    expect(defaultCredentialReader('win32')).toBe(readWindowsCredentialManagerCredential);
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const served = await serveCoreResponses((path) =>
      path === '/health/live'
        ? { status: 200, body: JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }) }
        : { status: 403, body: JSON.stringify({ error: { code: 'TEST_CORE_REJECTED' } }) },
    );
    const descriptorPath = join(dataDir, RUNTIME_DESCRIPTOR_FILENAME);
    const descriptor = {
      schemaVersion: 2,
      runtimeId: 'runtime-1',
      installationId: 'installation-1',
      bootstrapCredentialAccount: 'bootstrap-account',
      pid: process.pid,
      port: served.port,
      canonicalUrl: `http://127.0.0.1:${served.port}/`,
      startedAtMs: 1,
    };
    writeFileSync(descriptorPath, JSON.stringify(descriptor));
    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => null, platform: 'win32' })).rejects.toMatchObject({
      code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING',
    });

    const client = await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32), platform: 'win32' });
    await expect(client.status('codex')).rejects.toMatchObject({ code: 'TEST_CORE_REJECTED' });

    writeFileSync(descriptorPath, JSON.stringify({ ...descriptor, runtimeId: 'foreign-runtime' }));
    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32), platform: 'win32' })).rejects.toMatchObject({
      code: 'CORE_RUNTIME_IDENTITY_MISMATCH',
    });
  });

  it('reports an unreachable listener and a failed Windows task activation without a fallback owner', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const listener = createServer();
    servers.push(listener);
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') listener.once('error', rejectListen);
      listener.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') listener.off('error', rejectListen);
        resolveListen();
      });
    });
    const port = (listener.address() as AddressInfo).port;
    await new Promise<void>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('listener fixture server did not close')), 2_000);
      listener.close((error) => {
        clearTimeout(timer);
        if (error === undefined) resolveClose();
        else rejectClose(error);
      });
      listener.closeAllConnections();
    });
    writeFileSync(
      join(dataDir, RUNTIME_DESCRIPTOR_FILENAME),
      JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'stopped-runtime',
        installationId: 'installation-1',
        bootstrapCredentialAccount: 'bootstrap-account',
        pid: process.pid,
        port,
        canonicalUrl: `http://127.0.0.1:${port}/`,
        startedAtMs: 1,
      }),
    );
    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32), platform: 'win32' })).rejects.toMatchObject({
      code: 'CORE_UNREACHABLE',
    });

    rmSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
    await expect(
      withWindowsCoreStart({ dataDir }, () => AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => null }), {
        activateExisting: async () => {
          throw new Error('task scheduler denied activation');
        },
      }),
    ).rejects.toMatchObject({ code: 'CORE_WINDOWS_TASK_START_FAILED' });
  });

  it('bounds the Windows task activation wait when no matching runtime appears', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
      directories.push(dataDir);
      const result = withWindowsCoreStart({ dataDir }, () => AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => null }), {
        activateExisting: async () => true,
      });
      const rejection = expect(result).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
      await vi.advanceTimersByTimeAsync(6_200);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps default paths platform-native and refuses activation during uninstall', async () => {
    expect(defaultConnectorDataDir({ platform: 'darwin', homeDir: '/home' })).toBe('/home/Library/Application Support/Sapilume/control/runtime');
    expect(defaultConnectorDataDir({ platform: 'win32', homeDir: 'C:\\Users\\test', localAppData: 'D:\\Data' })).toBe('D:\\Data\\Sapilume\\control\\runtime');
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    writeFileSync(join(dataDir, 'uninstall.in-progress'), '1');
    await expect(
      withWindowsCoreStart({ dataDir }, () => AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => null }), {
        activateExisting: vi.fn(async () => true),
      }),
    ).rejects.toMatchObject({ code: 'CORE_UNINSTALL_IN_PROGRESS' });
    await expect(withDesktopCoreAvailability({ dataDir }, async () => 'unchanged')).resolves.toBe('unchanged');
  });
});
