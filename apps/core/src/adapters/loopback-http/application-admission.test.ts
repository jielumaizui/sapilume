import Fastify, { type FastifyRequest } from 'fastify';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { installApplicationAdmissionTransport } from './application-admission.js';

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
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

    expect((await app.inject({ method: 'GET', url: '/lease' })).statusCode).toBe(200);
    expect(request).not.toBeNull();
    expect(() => transport.requestSignal(request!)).toThrow(/after its lease had released/);
    await app.close();
  });

  it('does not cancel a valid non-keepalive request queued behind an exclusive switch', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
    const transport = installApplicationAdmissionTransport({ app, admissionGate: gate });
    let observeSignal!: (signal: AbortSignal) => void;
    const observedSignal = new Promise<AbortSignal>((resolve) => {
      observeSignal = resolve;
    });
    app.get('/queued', async (request) => {
      observeSignal(transport.requestSignal(request));
      return { ok: true };
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    await gate.enter('exclusive', 'MUTATION');
    const release = deferred();
    const exclusive = gate.runExclusive('exclusive', 'ALL', () => release.promise);
    const response = new Promise<number>((resolve, reject) => {
      const pending = httpRequest({ host: '127.0.0.1', port, path: '/queued', agent: false }, (reply) => {
        reply.resume();
        reply.on('end', () => resolve(reply.statusCode ?? 0));
      });
      pending.on('error', reject);
      pending.end();
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    await exclusive;
    gate.leave('exclusive');

    await expect(response).resolves.toBe(200);
    expect((await observedSignal).aborted).toBe(false);
    await app.close();
  });

  it('cancels a queued lease when the HTTP client actually aborts', async () => {
    const app = Fastify({ logger: false });
    const gate = new ApplicationAdmissionGate();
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
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    await gate.enter('exclusive', 'MUTATION');
    const release = deferred();
    const exclusive = gate.runExclusive('exclusive', 'ALL', () => release.promise);
    let clientSocket: import('node:net').Socket | null = null;
    const aborted = new Promise<void>((resolve) => {
      const pending = httpRequest({ host: '127.0.0.1', port, path: '/queued', agent: false });
      pending.on('socket', (socket) => {
        clientSocket = socket;
      });
      pending.on('error', () => resolve());
      pending.end();
    });
    await received.promise;
    clientSocket!.destroy();
    await aborted;
    await serverSocketClosed.promise;
    release.resolve();
    await exclusive;
    gate.leave('exclusive');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(handled).toBe(false);
    await app.close();
  });
});
