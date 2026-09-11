import Fastify, { type FastifyRequest } from 'fastify';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { installApplicationAdmissionTransport } from './application-admission.js';

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = vi.fn(resolvePromise);
  });
  return { promise, resolve };
}

describe('application admission transport', () => {
  it('holds the request lease through every onSend hook and releases it after the response', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    let request: FastifyRequest | null = null;
    app.addHook('onSend', async (current, _reply, payload) => {
      request = current;
      expect(transport.requestSignal(current).aborted).toBe(false);
      return payload;
    });
    app.get('/lease', async () => ({ ok: true }));

    try {
      expect((await app.inject({ method: 'GET', url: '/lease' })).statusCode).toBe(200);
      expect(request).not.toBeNull();
      expect(() => transport.requestSignal(request!)).toThrow(/after its lease had released/);
      if (process.platform !== 'win32') await app.close();
    } finally {
      if (process.platform === 'win32') await app.close();
    }
  });

  it('does not cancel a valid non-keepalive request queued behind an exclusive switch', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const release = deferred();
    let pendingRequest: ReturnType<typeof httpRequest> | undefined;
    let exclusive: Promise<void> | undefined;
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    let observedSignal: AbortSignal | undefined;
    app.get('/queued', async (request) => {
      observedSignal = transport.requestSignal(request);
      return { ok: true };
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const port = (app.server.address() as AddressInfo).port;

      await gate.enter('exclusive', 'MUTATION');
      exclusive = gate.runExclusive('exclusive', 'ALL', () => release.promise);
      const response = new Promise<number>((resolve, reject) => {
        const pending = httpRequest({ host: '127.0.0.1', port, path: '/queued', agent: false }, (reply) => {
          reply.resume();
          reply.on('end', () => resolve(reply.statusCode ?? 0));
        });
        if (process.platform === 'win32') pending.setTimeout(2_000, () => pending.destroy(new Error('queued response timed out')));
        pending.on('error', reject);
        pendingRequest = pending;
        pending.end();
      });
      if (process.platform === 'win32') void response.catch(() => undefined);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      await exclusive;
      gate.leave('exclusive');

      await expect(response).resolves.toBe(200);
      expect(observedSignal?.aborted).toBe(false);
      if (process.platform !== 'win32') await app.close();
    } finally {
      if (process.platform === 'win32') {
        release.resolve();
        pendingRequest?.destroy();
        try {
          await exclusive;
        } finally {
          gate.leave('exclusive');
          await app.close();
        }
      }
    }
  });

  it('cancels a queued lease when the HTTP client actually aborts', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const release = deferred();
    let pendingRequest: ReturnType<typeof httpRequest> | undefined;
    let exclusive: Promise<void> | undefined;
    const received = deferred();
    const serverSocketClosed = deferred();
    app.addHook('onRequest', async (request) => {
      request.raw.socket.once('close', () => serverSocketClosed.resolve());
      received.resolve();
    });
    installApplicationAdmissionTransport({ app, admissionGate: gate });
    let handled = false;
    app.get('/queued', async () => {
      handled = true;
      return { ok: true };
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const port = (app.server.address() as AddressInfo).port;

      await gate.enter('exclusive', 'MUTATION');
      exclusive = gate.runExclusive('exclusive', 'ALL', () => release.promise);
      let clientSocket: import('node:net').Socket | null = null;
      let aborted = false;
      const pending = httpRequest({ host: '127.0.0.1', port, path: '/queued', agent: false });
      pending.on('socket', (socket) => {
        clientSocket = socket;
      });
      pending.on('error', () => {
        aborted = true;
      });
      pendingRequest = pending;
      pending.end();
      await vi.waitFor(() => expect(received.resolve).toHaveBeenCalled());
      clientSocket!.destroy();
      await vi.waitFor(() => expect(aborted).toBe(true));
      await vi.waitFor(() => expect(serverSocketClosed.resolve).toHaveBeenCalled());
      release.resolve();
      await exclusive;
      gate.leave('exclusive');
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(handled).toBe(false);
      if (process.platform !== 'win32') await app.close();
    } finally {
      if (process.platform === 'win32') {
        release.resolve();
        pendingRequest?.destroy();
        try {
          await exclusive;
        } finally {
          gate.leave('exclusive');
          await app.close();
        }
      }
    }
  });

  it('holds an admitted lease after disconnect until the active handler has unwound', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    const handlerStarted = deferred();
    const releaseHandler = deferred();
    let pendingRequest: ReturnType<typeof httpRequest> | undefined;
    let exclusive: Promise<void> | undefined;
    const handlerUnwound = deferred();
    const serverSocketClosed = deferred();
    let observedRequestSignal: AbortSignal | undefined;
    app.get('/disconnect', async (request, reply) => {
      observedRequestSignal = transport.requestSignal(request);
      request.raw.socket.once('close', () => serverSocketClosed.resolve());
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/plain' });
      reply.raw.write('prefix');
      handlerStarted.resolve();
      await releaseHandler.promise;
      handlerUnwound.resolve();
      if (!reply.raw.destroyed) reply.raw.end('tail');
      return reply;
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const port = (app.server.address() as AddressInfo).port;

      let clientClosed = false;
      const pending = httpRequest({ host: '127.0.0.1', port, path: '/disconnect', agent: false }, (response) => {
        response.destroy();
        clientClosed = true;
      });
      pendingRequest = pending;
      pending.on('error', () => {
        clientClosed = true;
      });
      pending.end();
      await vi.waitFor(() => expect(handlerStarted.resolve).toHaveBeenCalled());
      await vi.waitFor(() => expect(clientClosed).toBe(true));
      await vi.waitFor(() => expect(serverSocketClosed.resolve).toHaveBeenCalled());
      expect(observedRequestSignal?.aborted).toBe(true);

      await gate.enter('restore', 'MUTATION');
      let exclusiveEntered = false;
      exclusive = gate.runExclusive('restore', 'ALL', async () => {
        exclusiveEntered = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(exclusiveEntered).toBe(false);

      releaseHandler.resolve();
      await vi.waitFor(() => expect(handlerUnwound.resolve).toHaveBeenCalled());
      await exclusive;
      expect(exclusiveEntered).toBe(true);
      gate.leave('restore');
      if (process.platform !== 'win32') await app.close();
    } finally {
      if (process.platform === 'win32') {
        releaseHandler.resolve();
        pendingRequest?.destroy();
        try {
          await exclusive;
        } finally {
          gate.leave('restore');
          await app.close();
        }
      }
    }
  });
});
