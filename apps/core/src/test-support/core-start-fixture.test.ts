import { createServer, type RequestListener, type Server } from 'node:http';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loopbackHttp } from './core-start-fixture.js';

interface HttpFixture {
  readonly server: Server;
  readonly sockets: Set<Socket>;
  readonly port: number;
}

const fixtures: HttpFixture[] = [];

async function fixture(listener: RequestListener): Promise<HttpFixture> {
  const server = createServer(listener);
  const sockets = new Set<Socket>();
  const value = { server, sockets, port: 0 };
  if (process.platform === 'win32') fixtures.push(value);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TEST_HTTP_FIXTURE_ADDRESS_INVALID');
  value.port = address.port;
  if (process.platform !== 'win32') fixtures.push(value);
  return value;
}

async function closeFixture(value: HttpFixture): Promise<void> {
  const index = fixtures.indexOf(value);
  if (process.platform !== 'win32' && index >= 0) fixtures.splice(index, 1);
  const closed = [...value.sockets].map((socket) => once(socket, 'close'));
  await new Promise<void>((resolve, reject) => value.server.close((error) => (error === undefined ? resolve() : reject(error))));
  await Promise.all(closed);
  expect(value.sockets.size).toBe(0);
  if (process.platform === 'win32' && index >= 0) fixtures.splice(index, 1);
}

afterEach(async () => {
  const pending = fixtures.splice(0);
  const failures: unknown[] = [];
  for (const value of pending) {
    for (const socket of value.sockets) socket.destroy();
    if (process.platform === 'win32') {
      try {
        if (value.server.listening) {
          await new Promise<void>((resolve, reject) => value.server.close((error) => (error === undefined ? resolve() : reject(error))));
        }
      } catch (error) {
        failures.push(error);
      }
    } else {
      await new Promise<void>((resolve) => value.server.close(() => resolve()));
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'HTTP fixture cleanup failed');
});

describe('bounded shared test HTTP owner', () => {
  it('deadlines a server that never sends headers and closes its socket', async () => {
    const value = await fixture(() => {});
    await expect(loopbackHttp({ port: value.port, path: '/', deadlineMs: 100 })).rejects.toMatchObject({
      code: 'TEST_HTTP_DEADLINE_EXCEEDED',
    });
    await closeFixture(value);
  });

  it('deadlines a response that stops after a partial body', async () => {
    const value = await fixture((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('partial');
    });
    await expect(loopbackHttp({ port: value.port, path: '/', deadlineMs: 100 })).rejects.toMatchObject({
      code: 'TEST_HTTP_DEADLINE_EXCEEDED',
    });
    await closeFixture(value);
  });

  it('rejects a partial response whose transport disconnects', async () => {
    const value = await fixture((_request, response) => {
      response.writeHead(200, { 'content-length': '12' });
      response.flushHeaders();
      response.write('partial');
      setImmediate(() => response.socket?.destroy());
    });
    await expect(loopbackHttp({ port: value.port, path: '/', deadlineMs: 1_000 })).rejects.toMatchObject({
      code: 'TEST_HTTP_RESPONSE_ABORTED',
    });
    await closeFixture(value);
  });

  it('rejects and closes a response above its exact byte limit', async () => {
    const value = await fixture((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('123456');
    });
    await expect(loopbackHttp({ port: value.port, path: '/', maximumResponseBytes: 5 })).rejects.toMatchObject({
      code: 'TEST_HTTP_RESPONSE_TOO_LARGE',
    });
    await closeFixture(value);
  });

  it('collects a normal multi-chunk response exactly', async () => {
    const value = await fixture((_request, response) => {
      response.writeHead(201, { 'x-fixture': 'bounded' });
      response.write('first-');
      response.end('second');
    });
    await expect(loopbackHttp({ port: value.port, path: '/' })).resolves.toMatchObject({
      status: 201,
      headers: { 'x-fixture': 'bounded' },
      body: 'first-second',
    });
    await closeFixture(value);
  });

  it('settles caller cancellation and closes the in-flight socket', async () => {
    const value = await fixture(() => {});
    const controller = new AbortController();
    const pending = loopbackHttp({ port: value.port, path: '/', signal: controller.signal, deadlineMs: 1_000 });
    controller.abort(new Error('test cancellation'));
    await expect(pending).rejects.toMatchObject({ code: 'TEST_HTTP_ABORTED' });
    await closeFixture(value);
  });
});
