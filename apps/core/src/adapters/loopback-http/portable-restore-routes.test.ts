import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PortableArchiveRestoreError } from '../../composition/portable-archive-restore.js';
import { registerPortableRestoreRoutes } from './portable-restore-routes.js';

const operationId = 'da6b3888-10ec-429e-8587-da9184ca26e1';
const confirmBody = JSON.stringify({
  archivePath: 'fixture.sappa',
  passphrase: 'a valid portable passphrase',
  previewBindingDigest: 'a'.repeat(64),
});

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = vi.fn(resolvePromise);
  });
  return { promise, resolve };
}

function restoreServer(confirm: () => Promise<{ readonly operationId: string; readonly state: 'ACCEPTED_FOR_RESTART'; readonly reconnect: true }>) {
  const app = Fastify({ logger: false });
  const finishAcceptedResponse = vi.fn();
  registerPortableRestoreRoutes({
    app,
    options: {
      portableRestore: {
        confirm,
        finishAcceptedResponse,
      },
      userControl: {
        getState: () => ({ userId: 'user-1' }),
      },
    },
    runMutationExclusive: async (_requestId: string, operation: () => Promise<void>) => operation(),
    sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
  } as unknown as Parameters<typeof registerPortableRestoreRoutes>[0]);
  return { app, finishAcceptedResponse };
}

async function beginConfirmRequest(port: number): Promise<{ readonly close: () => Promise<void> }> {
  let clientSocket: import('node:net').Socket | null = null;
  let resolveClosed = (): void => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const pending = httpRequest({
    host: '127.0.0.1',
    port,
    path: `/api/v1/portable-restores/${operationId}/confirm`,
    method: 'POST',
    agent: false,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(confirmBody) },
  });
  pending.on('socket', (socket) => {
    clientSocket = socket;
  });
  pending.on('error', () => {
    if (process.platform !== 'win32') resolveClosed();
  });
  pending.on('close', resolveClosed);
  pending.end(confirmBody);
  return {
    close: async () => {
      if (process.platform === 'win32') pending.destroy();
      else clientSocket?.destroy();
      if (process.platform === 'win32') await vi.waitFor(() => expect(pending.closed).toBe(true));
      else await closed;
    },
  };
}

describe('portable restore routes', () => {
  it('finishes an accepted handoff once when the response closed before confirmation completed', async () => {
    const confirmStarted = deferred();
    const releaseConfirm = deferred();
    const { app, finishAcceptedResponse } = restoreServer(async () => {
      confirmStarted.resolve();
      await releaseConfirm.promise;
      return { operationId, state: 'ACCEPTED_FOR_RESTART', reconnect: true };
    });
    let request: Awaited<ReturnType<typeof beginConfirmRequest>> | undefined;
    await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      request = await beginConfirmRequest((app.server.address() as AddressInfo).port);
      await vi.waitFor(() => expect(confirmStarted.resolve).toHaveBeenCalled());
      await request.close();
      expect(finishAcceptedResponse).not.toHaveBeenCalled();

      releaseConfirm.resolve();
      await vi.waitFor(() => expect(finishAcceptedResponse).toHaveBeenCalledTimes(1));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finishAcceptedResponse).toHaveBeenCalledTimes(1);
    } finally {
      if (process.platform === 'win32') {
        releaseConfirm.resolve();
        try {
          await request?.close();
        } finally {
          await app.close();
        }
      } else {
        await app.close();
      }
    }
  });

  it('does not finish a rejected handoff after an early response close', async () => {
    const confirmStarted = deferred();
    const releaseConfirm = deferred();
    const confirmSettled = deferred();
    const { app, finishAcceptedResponse } = restoreServer(async () => {
      confirmStarted.resolve();
      await releaseConfirm.promise;
      confirmSettled.resolve();
      throw new PortableArchiveRestoreError('fixture rejection');
    });
    let request: Awaited<ReturnType<typeof beginConfirmRequest>> | undefined;
    await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      request = await beginConfirmRequest((app.server.address() as AddressInfo).port);
      await vi.waitFor(() => expect(confirmStarted.resolve).toHaveBeenCalled());
      await request.close();
      releaseConfirm.resolve();
      await vi.waitFor(() => expect(confirmSettled.resolve).toHaveBeenCalled());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finishAcceptedResponse).not.toHaveBeenCalled();
    } finally {
      if (process.platform === 'win32') {
        releaseConfirm.resolve();
        try {
          await request?.close();
        } finally {
          await app.close();
        }
      } else {
        await app.close();
      }
    }
  });
});
