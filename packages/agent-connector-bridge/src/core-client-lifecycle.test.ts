import { getEventListeners } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { verifiedLoopbackJson } from './core-client.js';

const observed = vi.hoisted(() => ({
  sockets: [] as Socket[],
  signals: [] as AbortSignal[],
  releaseClose: [] as Array<() => void>,
  suppressClose: false,
  backpressure: false,
}));
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    createConnection: (...args: Parameters<typeof actual.createConnection>) => {
      const socket = actual.createConnection(...args);
      observed.sockets.push(socket);
      if (observed.suppressClose) {
        const emit = socket.emit.bind(socket);
        vi.spyOn(socket, 'emit').mockImplementation((event, ...values) => {
          if (event !== 'close') return emit(event, ...values);
          observed.releaseClose.push(() => {
            emit(event, ...values);
          });
          return false;
        });
      }
      if (observed.backpressure) {
        const write = socket.write.bind(socket);
        vi.spyOn(socket, 'write').mockImplementation((...values) => {
          Reflect.apply(write, socket, values);
          return false;
        });
      }
      return socket;
    },
  };
});
vi.mock('./loopback-connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./loopback-connection.js')>();
  return {
    ...actual,
    requestOnLoopbackSocket: (input: Parameters<typeof actual.requestOnLoopbackSocket>[0]) => {
      observed.signals.push(input.signal);
      return actual.requestOnLoopbackSocket(input);
    },
  };
});
const servers: Server[] = [];
afterEach(async () => {
  for (const release of observed.releaseClose.splice(0)) release();
  for (const socket of observed.sockets.splice(0)) socket.destroy();
  observed.signals.length = 0;
  observed.suppressClose = false;
  observed.backpressure = false;
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function peer() {
  const received: { path: string; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      received.push({ path: request.url!, body });
      response.end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: 'lifecycle' } : { accepted: true }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, received };
}
function expectReleased(): void {
  for (const socket of observed.sockets) {
    expect(socket.destroyed).toBe(true);
    for (const event of ['data', 'error', 'close']) expect(socket.listenerCount(event)).toBe(0);
  }
  for (const signal of observed.signals) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
}
it('does not resend after real socket.write reports backpressure and releases every request listener', async () => {
  observed.backpressure = true;
  const { port, received } = await peer();
  await expect(
    verifiedLoopbackJson({ port, runtimeId: 'lifecycle', prepare: async () => ({ method: 'POST', path: '/once', headers: {}, body: '只发一次 🌱' }) }),
  ).resolves.toMatchObject({ body: { accepted: true } });
  expect(received).toEqual([
    { path: '/health/live', body: '' },
    { path: '/once', body: '只发一次 🌱' },
  ]);
  expect(observed.sockets).toHaveLength(1);
  expectReleased();
});
it.each([undefined, null, new Error('synthetic primary')])('retains a thrown primary (%s) and an independent unconfirmed close failure', async (primary) => {
  observed.suppressClose = true;
  const { port, received } = await peer();
  const result = await verifiedLoopbackJson({
    port,
    runtimeId: 'lifecycle',
    prepare: async () => {
      throw primary;
    },
  }).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  const errors = (result as AggregateError).errors;
  expect(errors).toHaveLength(2);
  expect(errors[0]).toBe(primary);
  expect(errors[1]).toMatchObject({ code: 'CORE_CONNECTION_CLOSE_UNCONFIRMED' });
  expect(received).toEqual([{ path: '/health/live', body: '' }]);
  for (const release of observed.releaseClose.splice(0)) release();
  expectReleased();
});
it('does not report success while its socket close remains unconfirmed', async () => {
  observed.suppressClose = true;
  const { port } = await peer();
  await expect(
    verifiedLoopbackJson({ port, runtimeId: 'lifecycle', prepare: async () => ({ method: 'POST', path: '/once', headers: {} }) }),
  ).rejects.toMatchObject({ code: 'CORE_CONNECTION_CLOSE_UNCONFIRMED' });
  for (const release of observed.releaseClose.splice(0)) release();
  expectReleased();
});

it('isolates concurrent success and wrong-epoch failure and releases both socket lifecycles', async () => {
  const { port, received } = await peer();
  const prepare = vi.fn(async () => ({ method: 'POST', path: '/success', headers: {} }));
  const forbiddenPrepare = vi.fn(async () => ({ method: 'POST', path: '/forbidden', headers: {} }));
  const results = await Promise.allSettled([
    verifiedLoopbackJson({ port, runtimeId: 'lifecycle', prepare }),
    verifiedLoopbackJson({ port, runtimeId: 'foreign', prepare: forbiddenPrepare }),
  ]);
  expect(results[0]).toMatchObject({ status: 'fulfilled', value: { body: { accepted: true } } });
  expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'CORE_RUNTIME_IDENTITY_MISMATCH' } });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(forbiddenPrepare).not.toHaveBeenCalled();
  expect(received.map((entry) => entry.path).sort()).toEqual(['/health/live', '/health/live', '/success']);
  expect(observed.sockets).toHaveLength(2);
  expectReleased();
});
