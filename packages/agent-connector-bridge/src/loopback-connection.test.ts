import { getEventListeners } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { verifiedLoopbackJson } from './core-client.js';
import { requestOnLoopbackSocket } from './loopback-connection.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function peer(write: (socket: Socket, request: string) => void): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0) return;
      const header = buffered.subarray(0, end).toString('latin1');
      const length = Number(/Content-Length: ([0-9]+)/iu.exec(header)?.[1] ?? '0');
      if (buffered.length < end + 4 + length) return;
      const request = buffered.subarray(0, end + 4 + length).toString('utf8');
      buffered = buffered.subarray(end + 4 + length);
      write(socket, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return (server.address() as { port: number }).port;
}

it.each([
  'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}',
  'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}',
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n{}',
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nnope\r\n',
  'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}ZZ',
  'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}unrequested',
])('rejects malformed health framing before reading credentials: %s', async (wire) => {
  let prepared = false;
  const port = await peer((socket) => socket.write(wire));
  await expect(
    verifiedLoopbackJson({
      port,
      runtimeId: 'framed-runtime',
      prepare: async () => {
        prepared = true;
        return { method: 'POST', path: '/sensitive', headers: {} };
      },
    }),
  ).rejects.toMatchObject({ code: 'CORE_RESPONSE_INVALID' });
  expect(prepared).toBe(false);
});

it('parses split chunk framing and preserves the canonical Host and exact body length on one socket', async () => {
  const requests: string[] = [];
  const connections = new Set<Socket>();
  const port = await peer((socket, request) => {
    connections.add(socket);
    requests.push(request);
    const body = JSON.stringify(request.startsWith('GET /health/live') ? { status: 'ok', runtimeId: 'framed-runtime' } : { accepted: true });
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
    socket.write(`${Buffer.byteLength(body).toString(16)}\r`);
    setImmediate(() => {
      socket.write(`\n${body}\r\n0\r`);
      setImmediate(() => socket.write('\n\r\n'));
    });
  });
  await expect(
    verifiedLoopbackJson({
      port,
      runtimeId: 'framed-runtime',
      prepare: async () => ({
        method: 'POST',
        path: '/ticket',
        headers: { host: `sapilume-test.localhost:${port}`, 'content-length': '0' },
      }),
    }),
  ).resolves.toMatchObject({ status: 200, body: { accepted: true } });
  expect(connections.size).toBe(1);
  expect(requests[1]).toContain(`Host: sapilume-test.localhost:${port}\r\n`);
  expect(requests[1]).toContain('Content-Length: 0');
});

it('preserves multibyte request and fragmented response bytes through complete Connection: close', async () => {
  const received: string[] = [];
  const text = '内容 🌱';
  const port = await peer((socket, request) => {
    received.push(request);
    const health = request.startsWith('GET /health/live');
    const body = Buffer.from(JSON.stringify(health ? { status: 'ok', runtimeId: 'framed-runtime' } : { text }));
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n${health ? '' : 'Connection: close\r\n'}\r\n`);
    socket.write(body.subarray(0, body.length - 2));
    setImmediate(() => {
      if (health) socket.write(body.subarray(body.length - 2));
      else socket.end(body.subarray(body.length - 2));
    });
  });
  const body = JSON.stringify({ text });
  await expect(
    verifiedLoopbackJson({ port, runtimeId: 'framed-runtime', prepare: async () => ({ method: 'POST', path: '/utf8', headers: {}, body }) }),
  ).resolves.toMatchObject({ body: { text } });
  expect(received).toHaveLength(2);
  expect(received[1]).toContain(`Content-Length: ${Buffer.byteLength(body)}\r\n`);
  expect(received[1]!.endsWith(body)).toBe(true);
});

it.each([
  { path: '/bad\r\nInjected: yes', headers: {} },
  { path: '/safe', headers: { 'x-secret': 'value\r\nInjected: yes' } },
  { path: '/safe', headers: { 'content-length': '99' } },
  { path: '/safe', headers: { 'transfer-encoding': 'chunked' } },
])('rejects request injection before sensitive bytes leave the actual socket: %j', async (prepared) => {
  const received: string[] = [];
  const port = await peer((socket, request) => {
    received.push(request);
    const body = JSON.stringify({ status: 'ok', runtimeId: 'framed-runtime' });
    socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  await expect(verifiedLoopbackJson({ port, runtimeId: 'framed-runtime', prepare: async () => ({ method: 'POST', ...prepared }) })).rejects.toMatchObject({
    code: 'CORE_RESPONSE_INVALID',
  });
  expect(received).toHaveLength(1);
  expect(received[0]).not.toContain('x-secret');
});

it.each(['before-write', 'awaiting-response'] as const)('releases raw request observers on abort %s without another write', async (stage) => {
  const controller = new AbortController();
  let requests = 0;
  const port = await peer(() => {
    requests += 1;
    controller.abort();
  });
  if (stage === 'before-write') controller.abort();
  const socket = createConnection({ host: '127.0.0.1', port });
  const closed = new Promise<void>((resolve) => socket.once('close', resolve));
  try {
    await expect(
      requestOnLoopbackSocket({
        socket,
        port,
        method: 'GET',
        path: '/probe',
        headers: {},
        signal: controller.signal,
        deadlineAtMs: performance.now() + 1000,
        maxResponseBytes: 1024,
        error: (code, message) => Object.assign(new Error(message), { code }),
      }),
    ).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    for (const event of ['data', 'error']) expect(socket.listenerCount(event)).toBe(0);
    expect(requests).toBe(stage === 'before-write' ? 0 : 1);
  } finally {
    socket.destroy();
    await closed;
  }
});
