import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  ApplicationAdmissionCancelled,
  type ApplicationAdmissionGate,
} from '../../support/request-quiescence.js';

/**
 * Installs the one HTTP-facing lease lifecycle for the application's canonical
 * admission owner. A request holds its lease until its response/error path has
 * fully unwound, so an exclusive operation never closes a database handle
 * beneath an aborted handler.
 */
export function installApplicationAdmissionTransport(input: {
  readonly app: FastifyInstance;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly bypass?: (request: FastifyRequest) => boolean;
}): {
  readonly requestSignal: (request: FastifyRequest) => AbortSignal;
} {
  const requests = new Map<
    string,
    { readonly controller: AbortController; readonly removeListeners: () => void }
  >();

  const release = (request: FastifyRequest): void => {
    const tracked = requests.get(request.id);
    if (tracked !== undefined) {
      tracked.removeListeners();
      requests.delete(request.id);
    }
    input.admissionGate.leave(request.id);
  };

  input.app.addHook('onRequest', async (request, reply) => {
    if (input.bypass?.(request) === true) return;
    const controller = new AbortController();
    const onDisconnected = (): void => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    const removeListeners = (): void => {
      request.raw.off('aborted', onDisconnected);
      reply.raw.off('close', onDisconnected);
    };
    requests.set(request.id, { controller, removeListeners });
    request.raw.once('aborted', onDisconnected);
    reply.raw.once('close', onDisconnected);
    try {
      await input.admissionGate.enter(
        request.id,
        request.method === 'GET' || request.method === 'HEAD' ? 'READ' : 'MUTATION',
        controller.signal,
      );
    } catch (error) {
      release(request);
      throw error;
    }
  });
  input.app.addHook('onSend', async (request, _reply, payload) => {
    release(request);
    return payload;
  });
  input.app.addHook('onResponse', async (request) => {
    release(request);
  });
  input.app.addHook('onError', async (request) => {
    release(request);
  });

  return Object.freeze({
    requestSignal(request: FastifyRequest): AbortSignal {
      const tracked = requests.get(request.id);
      if (tracked === undefined) {
        throw new ApplicationAdmissionCancelled();
      }
      return tracked.controller.signal;
    },
  });
}
