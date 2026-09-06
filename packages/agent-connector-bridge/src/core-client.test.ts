import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  defaultConnectorDataDir,
  defaultCredentialReader,
  readConnectorRuntimeDescriptor,
  readWindowsCredentialManagerCredential,
  withDesktopCoreAvailability,
  withWindowsCoreStart,
} from './core-client.js';

describe('AgentConnectorCoreClient runtime descriptor boundary', () => {
  const directories: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // On Windows the client uses its node:http loopback transport instead of
  // global fetch (see windowsLoopbackJson), so the exact-request contract is
  // captured by a real loopback server there; POSIX keeps the fetch stub.
  async function serveCoreResponses(
    responder: (path: string) => { readonly status: number; readonly body: string },
  ): Promise<{ readonly port: number; readonly calls: () => number }> {
    let calls = 0;
    const server = createServer((request, response) => {
      calls += 1;
      request.resume();
      request.on('end', () => {
        const answered = responder((request.url ?? '').split('?')[0] ?? '');
        response.writeHead(answered.status, { 'content-type': 'application/json' });
        response.end(answered.body);
      });
    });
    servers.push(server);
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    return { port: (server.address() as AddressInfo).port, calls: () => calls };
  }

  it('rejects a symlinked descriptor before it can contact another runtime', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const target = join(dataDir, 'foreign-runtime.json');
    writeFileSync(target, '{}');
    symlinkSync(target, join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
    const credentialReader = vi.fn();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader })).rejects.toMatchObject({
      code: 'CORE_RUNTIME_DESCRIPTOR_UNREADABLE',
    } satisfies Partial<CoreClientError>);
    expect(credentialReader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('starts only the existing Windows task and accepts its fresh runtime descriptor', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const activateExisting = vi.fn(async () => {
      writeFileSync(
        join(dataDir, RUNTIME_DESCRIPTOR_FILENAME),
        JSON.stringify({
          schemaVersion: 2,
          runtimeId: 'started-by-windows-task',
          installationId: 'test-installation',
          bootstrapCredentialAccount: 'test-account',
          pid: process.pid,
          parentPid: process.ppid,
          port: 23_117,
          canonicalUrl: 'http://sapilume.test:23117/',
          startedAtMs: 0,
        }),
      );
      return true;
    });
    let operationCalls = 0;

    await expect(
      withWindowsCoreStart(
        { dataDir },
        async () => {
          operationCalls += 1;
          if (operationCalls === 1) {
            throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_MISSING', 'Core is not running');
          }
          return 'connected-after-task-start';
        },
        { activateExisting },
      ),
    ).resolves.toBe('connected-after-task-start');

    expect(activateExisting).toHaveBeenCalledTimes(1);
    expect(operationCalls).toBe(2);
  });

  it.each([
    ['credential', 'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING'],
    ['403 business', 'TEST_CORE_REJECTED'],
    ['schema', 'CORE_RESPONSE_INVALID'],
  ])('calls the business operation once after a fresh runtime and preserves a stable %s error', async (_kind, code) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const activateExisting = vi.fn(async () => {
      writeFileSync(
        join(dataDir, RUNTIME_DESCRIPTOR_FILENAME),
        JSON.stringify({
          schemaVersion: 2,
          runtimeId: 'fresh-runtime',
          installationId: 'test-installation',
          bootstrapCredentialAccount: 'test-account',
          pid: process.pid,
          parentPid: process.ppid,
          port: 23_117,
          canonicalUrl: 'http://sapilume.test:23117/',
          startedAtMs: 0,
        }),
      );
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
          if (availabilityCalls === 1) throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_MISSING', 'Core is not running');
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
    const operation = vi.fn(async () => {
      throw new CoreClientError('CORE_UNREACHABLE', 'Core is not reachable');
    });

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
          contractVersion: 14,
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
          contractVersion: 14,
          outcome: 'CONNECTED',
          reasonCode: null,
          bindingKeychainAccount: 'account',
          sessionGeneration: 1,
          preference: 'enabled',
        },
      ],
      ['/internal/v2/connector/session-ended', { contractVersion: 14, outcome: 'ENDED' }],
      [
        '/internal/v2/connector/preflight',
        {
          contractVersion: 14,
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
          contractVersion: 14,
          outcome: 'ACCEPTED',
          inboxId: 'inbox',
          stopCycle: null,
        },
      ],
      [
        '/internal/v2/connector/context',
        {
          contractVersion: 14,
          outcome: 'TIMEOUT',
          contextText: null,
          contextPackIdentity: null,
          runId: null,
          explanationSummary: null,
        },
      ],
      [
        '/internal/v2/connector/context/replay',
        {
          contractVersion: 14,
          outcome: 'TIMEOUT',
          contextText: null,
          contextPackIdentity: null,
          runId: null,
          explanationSummary: null,
        },
      ],
      ['/extension', { extension: 'ok' }],
    ]);
    let port = 23_117;
    let loopback: { readonly calls: () => number } | null = null;
    let fetchSpy: ReturnType<typeof vi.fn> | undefined;
    if (process.platform === 'win32') {
      const served = await serveCoreResponses((path) => {
        const body = responses.get(path);
        return { status: body === undefined ? 404 : 200, body: JSON.stringify(body) };
      });
      port = served.port;
      loopback = served;
    } else {
      fetchSpy = vi.fn(async (url: string) => {
        const body = responses.get(new URL(url).pathname);
        return new Response(JSON.stringify(body), { status: body === undefined ? 404 : 200 });
      });
      vi.stubGlobal('fetch', fetchSpy);
    }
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
    expect(credentialReader).toHaveBeenCalledWith(expect.any(String), 'bootstrap-account');
    if (process.platform === 'win32') {
      expect(loopback?.calls()).toBe(9);
    } else {
      expect(fetchSpy).toHaveBeenCalledTimes(9);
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
    if (process.platform === 'win32') {
      const served = await serveCoreResponses(() => ({ status: 200, body: 'x'.repeat(300_000) }));
      descriptor.port = served.port;
      descriptor.canonicalUrl = `http://127.0.0.1:${served.port}/`;
    } else {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('x'.repeat(300_000), { status: 200 })),
      );
    }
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

  it.skipIf(process.platform !== 'win32')('covers the Windows credential, runtime identity and Core rejection boundaries', async () => {
    expect(defaultCredentialReader()).toBe(readWindowsCredentialManagerCredential);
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
    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => null })).rejects.toMatchObject({
      code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING',
    });

    const client = await AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) });
    await expect(client.status('codex')).rejects.toMatchObject({ code: 'TEST_CORE_REJECTED' });

    writeFileSync(descriptorPath, JSON.stringify({ ...descriptor, runtimeId: 'foreign-runtime' }));
    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) })).rejects.toMatchObject({
      code: 'CORE_RUNTIME_IDENTITY_MISMATCH',
    });
  });

  it.skipIf(process.platform !== 'win32')('reports an unreachable listener and a failed Windows task activation without a fallback owner', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    directories.push(dataDir);
    const listener = createServer();
    await new Promise<void>((resolveListen) => listener.listen(0, '127.0.0.1', resolveListen));
    const port = (listener.address() as AddressInfo).port;
    await new Promise<void>((resolveClose) => listener.close(() => resolveClose()));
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
    await expect(AgentConnectorCoreClient.connect({ dataDir, credentialReader: async () => 'x'.repeat(32) })).rejects.toMatchObject({
      code: 'CORE_UNREACHABLE',
    });

    rmSync(join(dataDir, RUNTIME_DESCRIPTOR_FILENAME));
    await expect(
      withWindowsCoreStart(
        { dataDir },
        async () => {
          throw new CoreClientError('CORE_UNREACHABLE', 'offline');
        },
        {
          activateExisting: async () => {
            throw new Error('task scheduler denied activation');
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'CORE_WINDOWS_TASK_START_FAILED' });
  });

  it.skipIf(process.platform !== 'win32')('bounds the Windows task activation wait when no fresh runtime descriptor appears', async () => {
    vi.useFakeTimers();
    try {
      const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
      directories.push(dataDir);
      const result = withWindowsCoreStart(
        { dataDir },
        async () => {
          throw new CoreClientError('CORE_RUNTIME_DESCRIPTOR_MISSING', 'offline');
        },
        { activateExisting: async () => true },
      );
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
      withWindowsCoreStart(
        { dataDir },
        async () => {
          throw new CoreClientError('CORE_UNREACHABLE', 'offline');
        },
        { activateExisting: vi.fn(async () => true) },
      ),
    ).rejects.toMatchObject({ code: 'CORE_UNINSTALL_IN_PROGRESS' });
    await expect(withDesktopCoreAvailability({ dataDir }, async () => 'unchanged')).resolves.toBe('unchanged');
  });
});
