import { mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { openDatabase } from '../sqlite/database.js';
import { APPLICATION_REQUEST_BODY_DEADLINE_MS, installApplicationAdmissionTransport } from './application-admission.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function socketTo(port: number): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return socket;
}

describe('HTTP admission lifetime boundaries', () => {
  it('does not start a handler after disconnect released its lease while a preHandler was pending', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-admission-before-handler-'));
    const db = openDatabase(join(root, 'test.db'), 1000);
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    const started = deferred<FastifyRequest>();
    const release = deferred();
    const hookDone = deferred();
    app.addHook('preHandler', async (request) => {
      started.resolve(request);
      await release.promise;
      hookDone.resolve();
    });
    const handler = vi.fn(async () => db.get('SELECT 1 AS value'));
    app.get('/before-handler', handler);
    let socket: Socket | undefined;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      socket = await socketTo((app.server.address() as AddressInfo).port);
      socket.write('GET /before-handler HTTP/1.1\r\nHost: localhost\r\n\r\n');
      const request = await started.promise;
      const closed = new Promise<void>((resolve) => request.raw.socket.once('close', () => resolve()));
      socket.destroy();
      await closed;
      expect(() => transport.requestSignal(request)).toThrow('after its lease had released');
      await gate.enter('replacement', 'MUTATION');
      await gate.runExclusive('replacement', 'ALL', async () => db.close());
      release.resolve();
      await hookDone.promise;
      await tick();
      expect(handler).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      socket?.destroy();
      gate.leave('replacement');
      await app.close();
      if (db.isOpen) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a real SQLite handle leased after reply.send until the handler has finished its later read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-admission-send-'));
    const db = openDatabase(join(root, 'test.db'), 1000);
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    installApplicationAdmissionTransport({ app, admissionGate: gate });
    const releaseHandler = deferred();
    const completed = deferred<{ value: number } | { error: string }>();
    let exclusive: Promise<void> | undefined;
    app.get('/send-first', async (_request, reply) => {
      reply.send({ accepted: true });
      await releaseHandler.promise;
      try {
        completed.resolve(db.get<{ value: number }>('SELECT 1 AS value')!);
      } catch (error) {
        completed.resolve({ error: String(error) });
      }
      return reply;
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await loopbackHttp({ port: (app.server.address() as AddressInfo).port, path: '/send-first', deadlineMs: 2000 });
      expect(response.status).toBe(200);
      await gate.enter('switch', 'MUTATION');
      let switched = false;
      exclusive = gate.runExclusive('switch', 'ALL', async () => {
        switched = true;
        db.close();
      });
      await tick();
      expect(switched).toBe(false);
      expect(db.isOpen).toBe(true);
      releaseHandler.resolve();
      await expect(completed.promise).resolves.toEqual({ value: 1 });
      await exclusive;
      expect(switched).toBe(true);
    } finally {
      releaseHandler.resolve();
      await exclusive;
      gate.leave('switch');
      await app.close();
      if (db.isOpen) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('settles an acquired lease exactly once when disconnect wins before enter returns', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const acquired = deferred();
    const returnEntry = deferred();
    const closed = deferred();
    let observed: FastifyRequest | undefined;
    app.addHook('onRequest', async (request) => {
      observed = request;
      request.raw.socket.once('close', () => closed.resolve());
    });
    installApplicationAdmissionTransport({ app, admissionGate: gate });
    const handler = vi.fn(async () => ({ ok: true }));
    app.get('/race', handler);
    const enter = gate.enter.bind(gate);
    const leave = vi.spyOn(gate, 'leave');
    let leaseId = '';
    let socket: Socket | undefined;
    let exclusive: Promise<void> | undefined;
    await gate.enter('switch', 'MUTATION');
    gate.enter = async (...args) => {
      await enter(...args);
      leaseId = args[0];
      observed!.raw.destroy();
      acquired.resolve();
      await returnEntry.promise;
    };
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      socket = await socketTo((app.server.address() as AddressInfo).port);
      socket.end('GET /race HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      await acquired.promise;
      await closed.promise;
      let switched = false;
      exclusive = gate.runExclusive('switch', 'ALL', async () => {
        switched = true;
      });
      await tick();
      expect(switched).toBe(false);
      returnEntry.resolve();
      await exclusive;
      expect(handler).not.toHaveBeenCalled();
      expect(leave.mock.calls.filter(([id]) => id === leaseId)).toHaveLength(1);
    } finally {
      returnEntry.resolve();
      socket?.destroy();
      await exclusive;
      gate.leave('switch');
      await app.close();
    }
  });

  it.each([
    ['POST', false],
    ['GET', true],
    ['HEAD', true],
  ] as const)('bounds an incomplete %s body by 60 seconds without renewing on bytes (static=%s)', async (method, staticRead) => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    installApplicationAdmissionTransport({ app, admissionGate: gate, isStaticRead: () => staticRead });
    const admitted = deferred();
    const secondChunk = deferred();
    const closed = deferred();
    app.addHook('onRequest', async (request) => {
      let chunks = 0;
      request.raw.on('data', () => {
        if (++chunks === 2) secondChunk.resolve();
      });
      request.raw.socket.once('close', () => closed.resolve());
      admitted.resolve();
    });
    const handler = vi.fn(async () => ({ ok: true }));
    app.route({ method, url: '/body', handler });
    let socket: Socket | undefined;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      socket = await socketTo((app.server.address() as AddressInfo).port);
      socket.write(`${method} /body HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
      await admitted.promise;
      expect(APPLICATION_REQUEST_BODY_DEADLINE_MS).toBe(60_000);
      await vi.advanceTimersByTimeAsync(30_000);
      socket.write(' ');
      await secondChunk.promise;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(socket.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closed.promise;
      expect(handler).not.toHaveBeenCalled();
      await gate.enter('switch', 'MUTATION');
      await gate.runExclusive('switch', 'ALL', async () => undefined);
      gate.leave('switch');
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await app.close();
    }
  });

  it('clears the input deadline after valid JSON parsing without cancelling later business work', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    const started = deferred<AbortSignal>();
    const release = deferred();
    let response: ReturnType<typeof loopbackHttp> | undefined;
    app.post('/business', async (request) => {
      started.resolve(transport.requestSignal(request));
      await release.promise;
      return { ok: true };
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      response = loopbackHttp({
        port: (app.server.address() as AddressInfo).port,
        path: '/business',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        deadlineMs: 120_000,
      });
      void response.catch(() => undefined);
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(signal.aborted).toBe(false);
      release.resolve();
      expect((await response).status).toBe(200);
    } finally {
      release.resolve();
      vi.useRealTimers();
      await response?.catch(() => undefined);
      await app.close();
    }
  });
  it.each([
    ['GET', false],
    ['HEAD', false],
    ['GET', true],
    ['HEAD', true],
  ] as const)('receives an explicit %s body without parsing or clearing its deadline (static=%s)', async (method, staticRead) => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    installApplicationAdmissionTransport({ app, admissionGate: gate, isStaticRead: () => staticRead });
    const enter = vi.spyOn(gate, 'enter');
    const handler = vi.fn(async () => ({ ok: true }));
    app.get('/read-body', handler);
    const admitted = deferred();
    app.addHook('preValidation', async () => {
      admitted.resolve();
    });
    let socket: Socket | undefined;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      socket = await socketTo((app.server.address() as AddressInfo).port);
      let response = '';
      socket.on('data', (chunk) => {
        response += chunk.toString();
      });
      const closed = new Promise<void>((resolve) => socket!.once('close', resolve));
      socket.write(
        `${method} /read-body HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: 2\r\nConnection: close\r\n\r\na`,
      );
      await admitted.promise;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(handler).not.toHaveBeenCalled();
      expect(response).toBe('');
      socket.write('b');
      await closed;
      expect(response).toMatch(/^HTTP\/1.1 200 /);
      expect(handler).toHaveBeenCalledOnce();
      expect(enter).toHaveBeenCalledTimes(staticRead ? 0 : 1);
      await vi.advanceTimersByTimeAsync(1);
      await gate.enter('drain', 'MUTATION');
      await gate.runExclusive('drain', 'ALL', async () => undefined);
      gate.leave('drain');
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await app.close();
    }
  });
  it.each([false, true])('drains a status handler through late SQLite work after transport disconnect=%s', async (disconnect) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-status-drain-'));
    const db = openDatabase(join(root, 'test.db'), 1000);
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({
      app,
      admissionGate: gate,
      isBackupStatusRead: (request) => request.routeOptions.url === '/api/v1/backup/status' && request.method === 'GET',
    });
    const started = deferred<AbortSignal>();
    const release = deferred();
    const completed = deferred<{ value: number }>();
    let socket: Socket | undefined;
    let response: ReturnType<typeof loopbackHttp> | undefined;
    app.get('/api/v1/backup/status', async (request, reply) => {
      started.resolve(transport.requestSignal(request));
      if (disconnect) {
        reply.raw.writeHead(200);
        reply.raw.write('{');
      } else reply.send({ state: 'RUNNING' });
      await release.promise;
      completed.resolve(db.get<{ value: number }>('SELECT 1 AS value')!);
      if (disconnect) reply.hijack();
      return reply;
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const port = (app.server.address() as AddressInfo).port;
      await gate.enter('restore', 'MUTATION');
      await gate.runExclusive('restore', 'ALL', async (owner) => {
        gate.openBackupStatusWindow(owner);
        if (disconnect) {
          socket = await socketTo(port);
          socket.write('GET /api/v1/backup/status HTTP/1.1\r\nHost: localhost\r\n\r\n');
        } else {
          response = loopbackHttp({ port, path: '/api/v1/backup/status' });
          void response.catch(() => undefined);
        }
        const signal = await started.promise;
        if (disconnect) {
          const aborted = new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
            if (signal.aborted) resolve();
          });
          socket!.destroy();
          await aborted;
        } else expect((await response!).status).toBe(200);
        let drained = false;
        const closing = gate.closeBackupStatusWindow(owner).then(() => {
          drained = true;
        });
        await tick();
        expect(drained).toBe(false);
        expect(db.isOpen).toBe(true);
        release.resolve();
        await expect(completed.promise).resolves.toEqual({ value: 1 });
        await closing;
        db.close();
      });
    } finally {
      release.resolve();
      socket?.destroy();
      await response?.catch(() => undefined);
      gate.leave('restore');
      await app.close();
      if (db.isOpen) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['onRequest', 'parser', 'preHandler', 'onSend'] as const)('releases the original tracker exactly once after a %s error', async (stage) => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    let observed!: FastifyRequest;
    app.addHook('onRequest', async (request) => {
      observed = request;
    });
    const reject = () => {
      throw Object.assign(new Error('SYNTHETIC_HOOK_FAILURE'), { statusCode: 400 });
    };
    if (stage === 'onRequest') app.addHook('onRequest', async () => reject());
    if (stage === 'preHandler') app.addHook('preHandler', async () => reject());
    if (stage === 'onSend') {
      let failed = false;
      app.addHook('onSend', async (_request, _reply, payload) => {
        if (!failed) {
          failed = true;
          reject();
        }
        return payload;
      });
    }
    const handler = vi.fn(async () => ({ ok: true }));
    app.post('/errors', handler);
    const entered = vi.spyOn(gate, 'enter');
    const left = vi.spyOn(gate, 'leave');
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await loopbackHttp({
        port: (app.server.address() as AddressInfo).port,
        path: '/errors',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stage === 'parser' ? '{' : '{}',
      });
      expect(response.status).toBe(400);
      expect(handler).toHaveBeenCalledTimes(stage === 'onSend' ? 1 : 0);
      await tick();
      expect(() => transport.requestSignal(observed)).toThrow('after its lease had released');
      expect(entered).toHaveBeenCalledTimes(stage === 'onRequest' ? 0 : 1);
      expect(left).toHaveBeenCalledTimes(stage === 'onRequest' ? 0 : 1);
      await gate.enter(observed.id, 'MUTATION');
      await gate.runExclusive(observed.id, 'ALL', async () => undefined);
      gate.leave(observed.id);
    } finally {
      await app.close();
    }
  });
});
