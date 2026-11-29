import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { AGENT_CONNECTOR_WIRE_MAX_BYTES } from '@sapilume/contracts/agent-connector-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore, StartCoreOptions } from '../../dist/composition/root.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort, loopbackHttp, loopbackUrlHttp } from '../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { openControlCenter } from './control-center-launcher.js';

const { startCore: productionStart } = await import('../../dist/composition/root.js');
const { coreRuntimePlatformPolicyFor: productionPolicy } = await import('../../dist/composition/core-runtime-platform-policy.js');
const { ApplicationAdmissionGate } = await import('../../dist/support/request-quiescence.js');
const { FILE_MAX_SIZE_MIB_KEY, FILE_MAX_SIZE_MIB_MIN, FILE_MAX_SIZE_MIB_MAX } = await import('../../dist/modules/source-evidence/source-evidence-contract.js');
const cores: RunningCore[] = [];
const roots: string[] = [];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of cores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  vi.restoreAllMocks();
  if (failures.length > 0) throw new AggregateError(failures, 'Core admission fixture cleanup failed');
});

async function fixture(options: Pick<StartCoreOptions, 'codexProbe' | 'runtimePlatformPolicy'> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-core-admission-'));
  roots.push(root);
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Synthetic admission fixture</title>');
  const dataDir = join(root, 'data');
  const platform = new FakePlatformAdapter(dataDir);
  const gate = new ApplicationAdmissionGate();
  const startOptions: StartCoreOptions = {
    ...ISOLATED_AGENT_PROBES,
    ...options,
    dataDir,
    uiDir,
    platform,
    admissionGate: gate,
    port: await freePort(),
    autoOpen: false,
    runtimePlatformPolicy: options.runtimePlatformPolicy ?? productionPolicy(process.platform === 'win32' ? 'windows' : 'macos'),
  };
  const core = await productionStart(startOptions);
  cores.push(core);
  await core.stack.stopBackgroundWork();
  const browser = await browserSession(core, platform, dataDir);
  return { core, gate, platform, dataDir, startOptions, ...browser };
}

async function browserSession(core: RunningCore, platform: FakePlatformAdapter, dataDir: string) {
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  expect(ticket).not.toBeNull();
  const bootstrap = await loopbackHttp({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  expect(bootstrap.status, bootstrap.body).toBe(200);
  const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
  const headers = {
    host: canonical.host,
    origin: canonical.origin,
    'content-type': 'application/json',
    'x-sapilume-web-session': session.sessionToken,
    'x-sapilume-csrf': session.csrfToken,
  };
  return { canonical, headers, session };
}

async function incompleteRequest(port: number, headers: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let response = '';
    const timer = setTimeout(() => socket.destroy(new Error('header rejection deadline')), 3000);
    socket.on('connect', () => socket.write(headers));
    socket.on('data', (chunk) => {
      response += chunk.toString();
      if (response.length > 65536) socket.destroy(new Error('response exceeded bound'));
    });
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

describe('compiled Core admission and restore observation', () => {
  it.each([
    ['native bootstrap credential', '/internal/v2/connector/bootstrap', '', 'application/json', 2, 401],
    ['native contract version', '/internal/v2/connector/preflight', '', 'application/json', 2, 409],
    ['Codex bootstrap credential', '/internal/v2/agents/codex/session-end-watch', '', 'application/json', 2, 401],
    ['Codex extension version', '/internal/v2/agents/codex/cognition/status', '', 'application/json', 2, 409],
    ['launcher credential', '/api/v1/session/open-ticket', '', 'application/json', 2, 401],
    ['missing Origin', '/api/v1/session/bootstrap', '', 'application/json', 2, 403],
    ['unknown API', '/api/v1/no-such-route', 'VALID', 'application/json', 2, 404],
    ['wrong method', '/api/v1/session', 'VALID', 'application/json', 2, 404],
    ['unsupported body', '/api/v1/session/bootstrap', 'VALID', 'application/octet-stream', 2, 415],
    ['oversized declared JSON', '/api/v1/session/bootstrap', 'VALID', 'application/json', AGENT_CONNECTOR_WIRE_MAX_BYTES + 1, 413],
  ] as const)('rejects %s from headers while ALL is held, without entering or reading SQLite', async (_name, path, origin, contentType, bytes, status) => {
    const f = await fixture();
    const release = deferred();
    await f.gate.enter('test-exclusive', 'MUTATION');
    const exclusive = f.gate.runExclusive('test-exclusive', 'ALL', () => release.promise);
    const enter = vi.spyOn(f.gate, 'enter');
    const read = vi.spyOn(f.core.stack.db, 'get');
    const write = vi.spyOn(f.core.stack.db, 'run');
    try {
      const response = await incompleteRequest(
        f.core.port,
        `POST ${path} HTTP/1.1\r\nHost: ${f.canonical.host}\r\n${origin === 'VALID' ? `Origin: ${f.canonical.origin}\r\n` : ''}` +
          `Content-Type: ${contentType}\r\nContent-Length: ${bytes}\r\nConnection: close\r\n\r\n{`,
      );
      expect(response).toMatch(new RegExp(`^HTTP/1.1 ${status} `));
      expect(enter).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await exclusive;
      f.gate.leave('test-exclusive');
    }
  });

  it('serves actual static GET/HEAD routes during ALL while registered session reads remain gated', async () => {
    const f = await fixture();
    const uiDir = f.startOptions.uiDir!;
    mkdirSync(join(uiDir, 'assets'));
    writeFileSync(join(uiDir, 'assets', 'test.js'), 'globalThis.synthetic = true;');
    const release = deferred();
    const entered = deferred();
    await f.gate.enter('static-test', 'MUTATION');
    const exclusive = f.gate.runExclusive('static-test', 'ALL', async () => {
      entered.resolve();
      await release.promise;
    });
    const controller = new AbortController();
    let pending: ReturnType<typeof loopbackHttp> | undefined;
    const enter = vi.spyOn(f.gate, 'enter');
    const read = vi.spyOn(f.core.stack.db, 'get');
    const write = vi.spyOn(f.core.stack.db, 'run');
    try {
      await entered.promise;
      for (const method of ['GET', 'HEAD']) {
        for (const path of ['/', '/sources', '/assets/test.js']) {
          const response = await loopbackHttp({ port: f.core.port, path, method, headers: { host: f.canonical.host, accept: 'text/html' }, deadlineMs: 3_000 });
          expect(response.status, `${method} ${path}`).toBe(200);
          expect(response.headers['x-content-type-options']).toBe('nosniff');
          if (method === 'HEAD') expect(response.body).toBe('');
          else expect(response.body).toContain(path.startsWith('/assets/') ? 'globalThis.synthetic' : '<title>Synthetic admission fixture</title>');
        }
      }
      for (const path of ['/api/no-page', '/%2561pi/no-page', '/assets/%00test.js', '/assets/missing.js']) {
        const response = await loopbackHttp({ port: f.core.port, path, headers: { host: f.canonical.host, accept: 'text/html' }, deadlineMs: 3_000 });
        expect(response.status, path).toBe(404);
        expect(response.body).not.toContain('Synthetic admission fixture');
      }
      const badHost = await loopbackHttp({ port: f.core.port, path: '/assets/test.js', headers: { host: 'attacker.invalid' }, deadlineMs: 3_000 });
      expect(badHost.status).toBe(403);
      expect(enter).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      let replied = false;
      pending = loopbackHttp({ port: f.core.port, path: '/api/v1/session', headers: f.headers, signal: controller.signal }).then((response) => {
        replied = true;
        return response;
      });
      void pending.catch(() => undefined);
      await vi.waitFor(() => expect(enter).toHaveBeenCalledOnce());
      expect(replied).toBe(false);
      expect(read).not.toHaveBeenCalled();
      release.resolve();
      await exclusive;
      f.gate.leave('static-test');
      expect((await pending).status).toBe(200);
      expect(read).toHaveBeenCalled();
    } finally {
      controller.abort();
      release.resolve();
      await exclusive;
      f.gate.leave('static-test');
      await pending?.catch(() => undefined);
    }
  });

  it('reads the open restore window under real leases, waits through closed SQLite, and authenticates against the published stack', async () => {
    const beforeClose = deferred();
    const allowClose = deferred();
    const candidateProbe = deferred();
    const allowPublish = deferred();
    let holdProbe = false;
    const f = await fixture({
      codexProbe: {
        probeCodex: async () => {
          if (holdProbe) {
            candidateProbe.resolve();
            await allowPublish.promise;
          }
          return ISOLATED_AGENT_PROBES.codexProbe.probeCodex();
        },
      },
    });
    const unseen = await browserSession(f.core, f.platform, f.dataDir);
    await f.core.close();
    cores.splice(cores.indexOf(f.core), 1);
    f.gate = new ApplicationAdmissionGate();
    f.core = await productionStart({ ...f.startOptions, admissionGate: f.gate });
    cores.push(f.core);
    await f.core.stack.stopBackgroundWork();
    const created = await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/create', method: 'POST', headers: f.headers, body: '{}' });
    expect(created.status, created.body).toBe(200);
    const backup = JSON.parse(created.body) as { path: string };
    const oldDatabase = f.core.stack.db;
    const oldSessions = f.core.stack.sessions;
    const portable = f.core.stack.portableArchive;
    const prepare = portable.prepareForDatabaseReplacement.bind(portable);
    vi.spyOn(portable, 'prepareForDatabaseReplacement').mockImplementationOnce(async (now) => {
      await prepare(now);
      beforeClose.resolve();
      await allowClose.promise;
    });
    const statusLeases = new Set<string>();
    const enter = f.gate.enter.bind(f.gate);
    const leave = f.gate.leave.bind(f.gate);
    vi.spyOn(f.gate, 'enter').mockImplementation(async (...args) => {
      await enter(...args);
      if (args[4] === 'BACKUP_STATUS') statusLeases.add(args[0]);
    });
    vi.spyOn(f.gate, 'leave').mockImplementation((id) => {
      statusLeases.delete(id);
      leave(id);
    });
    let restore: ReturnType<typeof loopbackHttp> | undefined;
    let pending: ReturnType<typeof loopbackHttp> | undefined;
    try {
      holdProbe = true;
      restore = loopbackHttp({
        port: f.core.port,
        path: '/api/v1/backup/restore',
        method: 'POST',
        headers: f.headers,
        body: JSON.stringify({ path: backup.path }),
        deadlineMs: 60_000,
      });
      void restore.catch(() => undefined);
      await Promise.race([
        beforeClose.promise,
        restore.then((result) => {
          throw new Error(`restore ended before open window: ${result.status} ${result.body}`);
        }),
      ]);
      expect(oldDatabase.isOpen).toBe(true);
      const verify = oldSessions.verify.bind(oldSessions);
      const verified = vi.spyOn(oldSessions, 'verify').mockImplementation((token) => {
        expect(statusLeases.size).toBeGreaterThan(0);
        return verify(token);
      });
      for (const headers of [f.headers, unseen.headers]) {
        const status = await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers });
        expect(status.status, status.body).toBe(200);
        expect(JSON.parse(status.body)).toMatchObject({ state: 'RUNNING', operation: 'RESTORE', phase: 'VALIDATE' });
      }
      expect(verified).toHaveBeenCalledTimes(2);
      const denied = await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers: { ...f.headers, 'x-sapilume-web-session': 'invalid' } });
      expect(denied.status).toBe(401);
      allowClose.resolve();
      await Promise.race([
        candidateProbe.promise,
        restore.then((result) => {
          throw new Error(`restore ended before closed window: ${result.status}`);
        }),
      ]);
      expect(oldDatabase.isOpen).toBe(false);
      expect(statusLeases.size).toBe(0);
      const read = vi.spyOn(oldDatabase, 'get');
      const write = vi.spyOn(oldDatabase, 'run');
      const timed = loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers: unseen.headers, deadlineMs: 15_000 });
      await expect(timed).rejects.toMatchObject({ code: 'TEST_HTTP_DEADLINE_EXCEEDED' });
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(verified).toHaveBeenCalledTimes(3);
      pending = loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers: unseen.headers });
      void pending.catch(() => undefined);
      allowPublish.resolve();
      const restored = await restore;
      expect(restored.status, restored.body).toBe(200);
      expect((await pending).status).toBe(401);
      const session = (JSON.parse(restored.body) as { session: { sessionToken: string } }).session;
      const current = await loopbackHttp({
        port: f.core.port,
        path: '/api/v1/backup/status',
        headers: { ...f.headers, 'x-sapilume-web-session': session.sessionToken },
      });
      expect(current.status, current.body).toBe(200);
      expect(JSON.parse(current.body)).toEqual({ state: 'IDLE' });
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(verified).toHaveBeenCalledTimes(3);
      expect(statusLeases.size).toBe(0);
    } finally {
      allowClose.resolve();
      allowPublish.resolve();
      await restore?.catch(() => undefined);
      await pending?.catch(() => undefined);
    }
  }, 30_000);

  it('enforces the production 60-second reception deadline on a real Core socket and then drains ALL', async () => {
    const f = await fixture();
    const admitted = deferred();
    const enter = f.gate.enter.bind(f.gate);
    vi.spyOn(f.gate, 'enter').mockImplementation(async (...args) => {
      await enter(...args);
      if (args[0] !== 'deadline-exclusive') admitted.resolve();
    });
    const verified = vi.spyOn(f.core.stack.sessions, 'verify');
    const socket = connect(f.core.port, '127.0.0.1');
    socket.on('error', () => undefined);
    const connected = new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => socket.once('close', resolve));
    const received: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    let exclusive: Promise<void> | undefined;
    const watchdog = setTimeout(() => socket.destroy(new Error('live deadline fixture exceeded 65 seconds')), 65_000);
    try {
      await connected;
      const started = performance.now();
      socket.write(
        `POST /api/v1/backup/create HTTP/1.1\r\nHost: ${f.canonical.host}\r\nOrigin: ${f.canonical.origin}\r\n` +
          `Content-Type: application/json\r\nContent-Length: 2\r\nX-Sapilume-Web-Session: ${f.session.sessionToken}\r\n` +
          `X-Sapilume-Csrf: ${f.session.csrfToken}\r\nConnection: close\r\n\r\n{`,
      );
      await Promise.race([
        admitted.promise,
        closed.then(() => {
          throw new Error('socket closed before admission');
        }),
      ]);
      await f.gate.enter('deadline-exclusive', 'MUTATION');
      let drained = false;
      exclusive = f.gate.runExclusive('deadline-exclusive', 'ALL', async () => {
        drained = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);
      await closed;
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(60_000);
      expect(elapsed).toBeLessThan(65_000);
      expect(Buffer.concat(received).length).toBe(0);
      await exclusive;
      expect(drained).toBe(true);
      expect(verified).not.toHaveBeenCalled();
      f.gate.leave('deadline-exclusive');
      const healthy = await loopbackHttp({ port: f.core.port, path: '/api/v1/session', headers: f.headers });
      expect(healthy.status, healthy.body).toBe(200);
    } finally {
      clearTimeout(watchdog);
      socket.destroy();
      await exclusive;
      f.gate.leave('deadline-exclusive');
    }
  }, 75_000);
  it('reauthenticates the original expiry and revocation facts on each open-window read', async () => {
    const f = await fixture();
    await f.gate.enter('session-boundary', 'MUTATION');
    try {
      const issued = f.core.stack.sessions.issue();
      const headers = { ...f.headers, 'x-sapilume-web-session': `${issued.sessionId}.${issued.secret}` };
      await f.gate.runExclusive('session-boundary', 'ALL', async (owner) => {
        f.gate.openBackupStatusWindow(owner);
        try {
          expect(
            (
              await loopbackHttp({
                port: f.core.port,
                path: '/api/v1/backup/status',
                headers: { ...headers, 'x-sapilume-web-session': `${issued.sessionId}.wrong-secret` },
              })
            ).status,
          ).toBe(401);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(issued.expiresAtMs - 1);
          expect((await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers })).status).toBe(200);
          vi.setSystemTime(issued.expiresAtMs);
          expect((await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers })).status).toBe(401);
          vi.useRealTimers();
          expect(f.core.stack.sessions.revokeAll()).toBeGreaterThan(0);
          expect((await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers })).status).toBe(401);
        } finally {
          vi.useRealTimers();
          await f.gate.closeBackupStatusWindow(owner);
        }
      });
    } finally {
      vi.useRealTimers();
      f.gate.leave('session-boundary');
    }
  });

  it('authenticates queued status with the original session after a real candidate failure rolls back', async () => {
    const candidateReady = deferred();
    const failCandidate = deferred();
    const policy = productionPolicy(process.platform === 'win32' ? 'windows' : 'macos');
    let injected = false;
    const f = await fixture({
      runtimePlatformPolicy: {
        ...policy,
        createComposition: (input) =>
          policy.createComposition({
            ...input,
            buildStack: (database) => {
              const stack = input.buildStack(database);
              if (!injected) {
                injected = true;
                vi.spyOn(stack.agentGateway, 'syncCatalog').mockImplementationOnce(async () => {
                  candidateReady.resolve();
                  await failCandidate.promise;
                  throw new Error('SYNTHETIC_CANDIDATE_CATALOG_FAILURE');
                });
              }
              return stack;
            },
          }),
      },
    });
    const created = await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/create', method: 'POST', headers: f.headers, body: '{}' });
    expect(created.status, created.body).toBe(200);
    const oldDatabase = f.core.stack.db;
    const restore = loopbackHttp({
      port: f.core.port,
      path: '/api/v1/backup/restore',
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ path: JSON.parse(created.body).path }),
    });
    void restore.catch(() => undefined);
    let pending: ReturnType<typeof loopbackHttp> | undefined;
    try {
      await Promise.race([
        candidateReady.promise,
        restore.then((result) => {
          throw new Error(`restore missed injected candidate: ${result.status}`);
        }),
      ]);
      expect(oldDatabase.isOpen).toBe(false);
      const read = vi.spyOn(oldDatabase, 'get');
      pending = loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers: f.headers });
      void pending.catch(() => undefined);
      failCandidate.resolve();
      const restored = await restore;
      expect(restored.status, restored.body).toBe(500);
      expect(JSON.parse(restored.body)).toMatchObject({ error: { code: 'RESTORE_SWITCH_FAILED' } });
      const status = await pending;
      expect(status.status, status.body).toBe(200);
      expect(JSON.parse(status.body)).toEqual({ state: 'IDLE' });
      expect(f.core.stack.db).not.toBe(oldDatabase);
      expect(read).not.toHaveBeenCalled();
      expect((await loopbackHttp({ port: f.core.port, path: '/api/v1/session', headers: f.headers })).status).toBe(200);
    } finally {
      failCandidate.resolve();
      await restore.catch(() => undefined);
      await pending?.catch(() => undefined);
    }
  }, 15_000);

  it.each(['file', 'field', 'tail'] as const)('keeps the absolute deadline until a slow multipart %s actually finishes', async (part) => {
    const f = await fixture();
    const entered = deferred();
    const configuration = f.core.stack.configurationCatalog;
    const effective = configuration.effectiveFileMaxSizeMiB.bind(configuration);
    vi.spyOn(configuration, 'effectiveFileMaxSizeMiB').mockImplementation(() => {
      entered.resolve();
      return effective();
    });
    const imported = vi.spyOn(f.core.stack.sourceIngestion, 'importManualFile');
    const boundary = 'sapilume-r06-deadline';
    const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const file = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\nContent-Type: text/plain\r\n\r\nsynthetic file`;
    const partial =
      part === 'field'
        ? `--${boundary}\r\nContent-Disposition: form-data; name="importRequestId"\r\n\r\nunfinished`
        : field('importRequestId', `slow-${part}`) + field('mode', 'IMPORT_ONLY') + file + (part === 'tail' ? `\r\n--${boundary}-` : '');
    let socket: ReturnType<typeof connect> | undefined;
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      socket = connect(f.core.port, '127.0.0.1');
      socket.on('error', () => undefined);
      const closed = new Promise<void>((resolve) => socket!.once('close', resolve));
      await new Promise<void>((resolve, reject) => {
        socket!.once('connect', resolve);
        socket!.once('error', reject);
      });
      socket.write(
        `POST /api/v1/sources/files HTTP/1.1\r\nHost: ${f.canonical.host}\r\nOrigin: ${f.canonical.origin}\r\n` +
          `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${Buffer.byteLength(partial) + 128}\r\n` +
          `X-Sapilume-Web-Session: ${f.session.sessionToken}\r\nX-Sapilume-Csrf: ${f.session.csrfToken}\r\n` +
          `Connection: close\r\n\r\n${partial}`,
      );
      await Promise.race([
        entered.promise,
        closed.then(() => {
          throw new Error('multipart closed before its real consumer');
        }),
      ]);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(socket.destroyed).toBe(false);
      expect(imported).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await closed;
      vi.useRealTimers();
      await f.gate.enter('multipart-drain', 'MUTATION');
      try {
        await f.gate.runExclusive('multipart-drain', 'ALL', async () => undefined);
      } finally {
        f.gate.leave('multipart-drain');
      }
      expect(imported).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      socket?.destroy();
    }
  });

  it('keeps the HOT boundary and imports a full 64 MiB file plus its multipart envelope', async () => {
    const f = await fixture();
    const setLimit = async (value: number) => {
      await f.gate.enter('file-limit', 'MUTATION');
      try {
        const catalog = f.core.stack.configurationCatalog;
        const entry = catalog.describe().find((item) => item.key === FILE_MAX_SIZE_MIB_KEY)!;
        catalog.change({ changes: [{ key: FILE_MAX_SIZE_MIB_KEY, value, expectedRevision: entry.revision }] });
        expect(catalog.effectiveFileMaxSizeMiB()).toBe(value);
      } finally {
        f.gate.leave('file-limit');
      }
    };
    const upload = (bytes: number, id: string) => {
      const boundary = 'sapilume-r06-capacity';
      const prefix =
        `--${boundary}\r\nContent-Disposition: form-data; name="importRequestId"\r\n\r\n${id}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="mode"\r\n\r\nIMPORT_ONLY\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="capacity.txt"\r\nContent-Type: text/plain\r\n\r\n`;
      const body = Buffer.concat([Buffer.from(prefix), Buffer.alloc(bytes, 0x61), Buffer.from(`\r\n--${boundary}--\r\n`)]);
      expect(body.length).toBeGreaterThan(bytes);
      return loopbackUrlHttp(
        'POST',
        new URL('/api/v1/sources/files', f.core.url).href,
        { ...f.headers, 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) },
        body,
        { deadlineMs: 60_000 },
      );
    };
    await setLimit(FILE_MAX_SIZE_MIB_MIN);
    const rejected = await upload(FILE_MAX_SIZE_MIB_MIN * 1024 * 1024 + 1, 'hot-over-limit');
    expect(rejected.status, rejected.body).toBe(413);
    expect(JSON.parse(rejected.body)).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    const exact = await upload(FILE_MAX_SIZE_MIB_MIN * 1024 * 1024, 'hot-exact');
    expect(exact.status, exact.body).toBe(200);
    expect(FILE_MAX_SIZE_MIB_MAX).toBe(64);
    await setLimit(FILE_MAX_SIZE_MIB_MAX);
    const maximum = await upload(64 * 1024 * 1024, 'full-file-plus-envelope');
    expect(maximum.status, maximum.body).toBe(200);
    expect(JSON.parse(maximum.body)).toMatchObject({ mode: 'IMPORT_ONLY', originalByteLength: 64 * 1024 * 1024, canonicalByteLength: 64 * 1024 * 1024 });
  }, 60_000);

  it('settles a bounded pipeline of running restore status after a paused client disconnects', async () => {
    const f = await fixture();
    const created = await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/create', method: 'POST', headers: f.headers, body: '{}' });
    expect(created.status, created.body).toBe(200);
    const ready = deferred();
    const allowClose = deferred();
    const closing = deferred();
    const portable = f.core.stack.portableArchive;
    const prepare = portable.prepareForDatabaseReplacement.bind(portable);
    vi.spyOn(portable, 'prepareForDatabaseReplacement').mockImplementationOnce(async (now) => {
      await prepare(now);
      ready.resolve();
      await allowClose.promise;
    });
    let drained = false;
    const closeWindow = f.gate.closeBackupStatusWindow.bind(f.gate);
    vi.spyOn(f.gate, 'closeBackupStatusWindow').mockImplementation(async (owner) => {
      closing.resolve();
      await closeWindow(owner);
      drained = true;
    });
    const requests = 256;
    const statusLeases = new Set<string>();
    let count = 0;
    const enter = f.gate.enter.bind(f.gate);
    const leave = f.gate.leave.bind(f.gate);
    vi.spyOn(f.gate, 'enter').mockImplementation(async (...args) => {
      await enter(...args);
      if (args[4] === 'BACKUP_STATUS') {
        statusLeases.add(args[0]);
        count += 1;
      }
    });
    vi.spyOn(f.gate, 'leave').mockImplementation((id) => {
      statusLeases.delete(id);
      leave(id);
    });
    const restore = loopbackHttp({
      port: f.core.port,
      path: '/api/v1/backup/restore',
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ path: JSON.parse(created.body).path }),
    });
    void restore.catch(() => undefined);
    let socket: ReturnType<typeof connect> | undefined;
    try {
      await Promise.race([
        ready.promise,
        restore.then((result) => {
          throw new Error(`restore missed pipeline window: ${result.status}`);
        }),
      ]);
      const progress = await loopbackHttp({ port: f.core.port, path: '/api/v1/backup/status', headers: f.headers });
      expect(progress.status, progress.body).toBe(200);
      expect(JSON.parse(progress.body)).toMatchObject({ state: 'RUNNING', operation: 'RESTORE', phase: 'VALIDATE' });
      expect(statusLeases.size).toBe(0);
      count = 0;
      const wire = (
        `GET /api/v1/backup/status HTTP/1.1\r\nHost: ${f.canonical.host}\r\n` +
        `X-Sapilume-Web-Session: ${f.session.sessionToken}\r\nConnection: keep-alive\r\n\r\n`
      ).repeat(requests);
      socket = connect(f.core.port, '127.0.0.1');
      socket.on('error', () => undefined);
      const closed = new Promise<void>((resolve) => socket!.once('close', resolve));
      await new Promise<void>((resolve, reject) => {
        socket!.once('connect', resolve);
        socket!.once('error', reject);
      });
      socket.pause();
      socket.write(wire);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      allowClose.resolve();
      await closing.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      console.info(
        'R06_RESTORE_STATUS_PIPELINE',
        JSON.stringify({
          requests,
          admitted: count,
          requestBytes: Buffer.byteLength(wire),
          progressBytes: Buffer.byteLength(progress.body),
          drainedBeforeDisconnect: drained,
          activeBeforeDisconnect: statusLeases.size,
        }),
      );
      socket.destroy();
      await closed;
      const restored = await restore;
      expect(restored.status, restored.body).toBe(200);
      expect(drained).toBe(true);
      expect(statusLeases.size).toBe(0);
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(requests);
    } finally {
      socket?.destroy();
      allowClose.resolve();
      await restore.catch(() => undefined);
    }
  }, 15_000);

  it('clears multipart reception time only after parts complete and permits later long import work', async () => {
    const f = await fixture();
    const began = deferred();
    const release = deferred();
    const source = f.core.stack.sourceIngestion;
    const importFile = source.importManualFile.bind(source);
    vi.spyOn(source, 'importManualFile').mockImplementationOnce(async (command) => {
      began.resolve();
      await release.promise;
      return importFile(command);
    });
    const boundary = 'sapilume-r06-completed-body';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="importRequestId"',
      '',
      'long-import',
      `--${boundary}`,
      'Content-Disposition: form-data; name="mode"',
      '',
      'IMPORT_ONLY',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="long.txt"',
      'Content-Type: text/plain',
      '',
      'Synthetic completed upload.',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    let response: ReturnType<typeof loopbackHttp> | undefined;
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      response = loopbackHttp({
        port: f.core.port,
        path: '/api/v1/sources/files',
        method: 'POST',
        headers: { ...f.headers, 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(Buffer.byteLength(body)) },
        body,
        deadlineMs: 120_000,
      });
      void response.catch(() => undefined);
      await Promise.race([
        began.promise,
        response.then((result) => {
          throw new Error(`upload ended before import: ${result.status}`);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(60_001);
      release.resolve();
      const result = await response;
      expect(result.status, result.body).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ mode: 'IMPORT_ONLY', originalByteLength: Buffer.byteLength('Synthetic completed upload.') });
    } finally {
      release.resolve();
      vi.useRealTimers();
      await response?.catch(() => undefined);
    }
  });
});
