import type { FastifyInstance, FastifyRequest } from 'fastify';

import { ApplicationAdmissionCancelled, type ApplicationAdmissionGate } from '../../support/request-quiescence.js';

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
    {
      readonly controller: AbortController;
      readonly removeListeners: () => void;
      handlerUnwound: boolean;
      responseFinished: boolean;
      transportTerminal: boolean;
    }
  >();

  const release = (request: FastifyRequest): void => {
    const tracked = requests.get(request.id);
    if (tracked === undefined) return;
    tracked.removeListeners();
    requests.delete(request.id);
    input.admissionGate.leave(request.id);
  };

  const settle = (request: FastifyRequest): void => {
    const tracked = requests.get(request.id);
    if (tracked?.handlerUnwound === true && tracked.transportTerminal) release(request);
  };

  const markHandlerUnwound = (request: FastifyRequest): void => {
    const tracked = requests.get(request.id);
    if (tracked === undefined) return;
    tracked.handlerUnwound = true;
    settle(request);
  };

  const markTransportTerminal = (request: FastifyRequest, abort: boolean): void => {
    const tracked = requests.get(request.id);
    if (tracked === undefined) return;
    if (abort) tracked.controller.abort();
    tracked.transportTerminal = true;
    settle(request);
  };

  input.app.addHook('onRoute', (route) => {
    const handler = route.handler;
    route.handler = async function (request, reply) {
      try {
        return await handler.call(this, request, reply);
      } finally {
        markHandlerUnwound(request);
      }
    };
  });

  input.app.addHook('onRequest', async (request, reply) => {
    if (input.bypass?.(request) === true) return;
    const controller = new AbortController();
    const onAborted = (): void => markTransportTerminal(request, true);
    const onRequestError = (): void => markTransportTerminal(request, true);
    const onResponseFinish = (): void => {
      const tracked = requests.get(request.id);
      if (tracked !== undefined) tracked.responseFinished = true;
      markTransportTerminal(request, false);
    };
    const onResponseClose = (): void => {
      const tracked = requests.get(request.id);
      markTransportTerminal(request, tracked?.responseFinished !== true);
    };
    const onResponseError = (): void => markTransportTerminal(request, true);
    const removeListeners = (): void => {
      request.raw.off('aborted', onAborted);
      request.raw.off('error', onRequestError);
      reply.raw.off('finish', onResponseFinish);
      reply.raw.off('close', onResponseClose);
      reply.raw.off('error', onResponseError);
    };
    requests.set(request.id, {
      controller,
      removeListeners,
      handlerUnwound: false,
      responseFinished: false,
      transportTerminal: false,
    });
    // IncomingMessage covers an incomplete request body. Once the body is
    // complete, ServerResponse terminal events cover both normal completion
    // and disconnect. The lease settles only after the handler has unwound.
    request.raw.once('aborted', onAborted);
    request.raw.once('error', onRequestError);
    reply.raw.once('finish', onResponseFinish);
    reply.raw.once('close', onResponseClose);
    reply.raw.once('error', onResponseError);
    try {
      await input.admissionGate.enter(request.id, request.method === 'GET' || request.method === 'HEAD' ? 'READ' : 'MUTATION', controller.signal);
    } catch (error) {
      release(request);
      throw error;
    }
  });
  input.app.addHook('onSend', async (request, _reply, payload) => {
    markHandlerUnwound(request);
    return payload;
  });
  input.app.addHook('onResponse', async (request) => {
    markHandlerUnwound(request);
    markTransportTerminal(request, false);
  });
  input.app.addHook('onError', async (request) => {
    markHandlerUnwound(request);
  });

  return Object.freeze({
    requestSignal(request: FastifyRequest): AbortSignal {
      const tracked = requests.get(request.id);
      if (tracked === undefined) {
        throw new ApplicationAdmissionCancelled('signal-after-release');
      }
      return tracked.controller.signal;
    },
  });
}
