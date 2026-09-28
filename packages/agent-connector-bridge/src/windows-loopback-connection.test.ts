import { createServer, type Socket } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { windowsVerifiedLoopbackJson } from './core-client.js';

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
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString();
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0) return;
      const request = buffered.slice(0, end);
      buffered = buffered.slice(end + 4);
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
    windowsVerifiedLoopbackJson({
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
    windowsVerifiedLoopbackJson({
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
