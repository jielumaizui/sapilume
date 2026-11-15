import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';

import { ApplicationAdmissionCancelled, type ApplicationAdmissionGate } from '../../support/request-quiescence.js';

export const APPLICATION_REQUEST_BODY_DEADLINE_MS = 60_000;

/** Preserve the original parser's size/error precedence for unknown bodies. */
export function requestHeaderGuards(check: (request: FastifyRequest, reply: FastifyReply) => boolean): {
  onRequest: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;
  preValidation: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;
} {
  const requiresBodyParser = (request: FastifyRequest): boolean =>
    request.method !== 'GET' && request.method !== 'HEAD' && request.headers['transfer-encoding'] !== undefined;
  return {
    onRequest: async (request, reply) => {
      if (!requiresBodyParser(request) && !check(request, reply)) return reply;
      return undefined;
    },
    preValidation: async (request, reply) => {
      if (requiresBodyParser(request) && !check(request, reply)) return reply;
      return undefined;
    },
  };
}

function hasRequestBody(request: FastifyRequest): boolean {
  return request.headers['transfer-encoding'] !== undefined || Number(request.headers['content-length'] ?? 0) > 0;
}

/** One request's transport lifetime; the gate remains the sole lease owner. */
class RequestAdmissionLifetime {
  readonly controller = new AbortController();
  private admissionSettled = true;
  private leaseAcquired = false;
  private handlerStarted = false;
  private handlerUnwound = false;
  private responseFinished = false;
  private transportTerminal = false;
  private released = false;
  private deadline: ReturnType<typeof setTimeout> | null;

  constructor(
    private readonly request: FastifyRequest,
    private readonly reply: FastifyReply,
    private readonly release: (leaseAcquired: boolean) => void,
  ) {
    request.raw.once('aborted', this.onAborted);
    request.raw.once('error', this.onAborted);
    reply.raw.once('finish', this.onResponseFinish);
    reply.raw.once('close', this.onResponseClose);
    reply.raw.once('error', this.onAborted);
    this.deadline = setTimeout(() => {
      this.onAborted();
      request.raw.destroy();
      reply.raw.destroy();
    }, APPLICATION_REQUEST_BODY_DEADLINE_MS);
    this.deadline.unref();
  }

  checkTransport(): void {
    if (this.request.raw.aborted || this.reply.raw.destroyed) this.onAborted();
  }

  beginAdmission(): void {
    this.controller.signal.throwIfAborted();
    this.admissionSettled = false;
  }

  entered(leaseAcquired: boolean): void {
    this.leaseAcquired = leaseAcquired;
    this.admissionSettled = true;
    if (this.controller.signal.aborted) {
      this.beforeHandlerFailed();
      throw new ApplicationAdmissionCancelled();
    }
    if ((this.request.method === 'GET' || this.request.method === 'HEAD') && !hasRequestBody(this.request)) this.bodyReceived();
  }

  entryFailed(): void {
    this.admissionSettled = true;
    this.beforeHandlerFailed();
  }

  startHandler(): void {
    this.controller.signal.throwIfAborted();
    this.handlerStarted = true;
  }

  finishHandler(): void {
    this.handlerUnwound = true;
    this.settle();
  }

  beforeHandlerFailed(): void {
    if (!this.handlerStarted) this.finishHandler();
  }

  bodyReceived(): void {
    this.controller.signal.throwIfAborted();
    this.clearDeadline();
  }

  async receiveIgnoredReadBody(): Promise<void> {
    // Fastify deliberately does not parse GET/HEAD bodies. Drain the original
    // stream without buffering or interpreting it, under the same deadline.
    const raw = this.request.raw;
    const signal = this.controller.signal;
    signal.throwIfAborted();
    if (raw.readableEnded) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        raw.off('end', onEnd);
        signal.removeEventListener('abort', onAbort);
      };
      const onEnd = (): void => {
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(new ApplicationAdmissionCancelled());
      };
      raw.once('end', onEnd);
      signal.addEventListener('abort', onAbort, { once: true });
      raw.resume();
      if (signal.aborted) onAbort();
    });
  }

  private readonly onAborted = (): void => {
    this.controller.abort();
    this.transportTerminal = true;
    this.beforeHandlerFailed();
    this.settle();
  };

  private readonly onResponseFinish = (): void => {
    this.responseFinished = true;
    this.transportTerminal = true;
    this.beforeHandlerFailed();
    this.settle();
  };

  private readonly onResponseClose = (): void => {
    if (this.responseFinished) this.onResponseFinish();
    else this.onAborted();
  };

  private clearDeadline(): void {
    if (this.deadline === null) return;
    clearTimeout(this.deadline);
    this.deadline = null;
  }

  private settle(): void {
    if (this.released || !this.admissionSettled || !this.handlerUnwound || !this.transportTerminal) return;
    this.released = true;
    this.clearDeadline();
    this.request.raw.off('aborted', this.onAborted);
    this.request.raw.off('error', this.onAborted);
    this.reply.raw.off('finish', this.onResponseFinish);
    this.reply.raw.off('close', this.onResponseClose);
    this.reply.raw.off('error', this.onAborted);
    this.release(this.leaseAcquired);
  }
}

/** A lease outlives both the actual handler and its response/error transport. */
export function installApplicationAdmissionTransport(input: {
  readonly app: FastifyInstance;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly isBackupStatusRead?: (request: FastifyRequest) => boolean;
  readonly isStaticRead?: (request: FastifyRequest) => boolean;
}): {
  readonly requestSignal: (request: FastifyRequest) => AbortSignal;
  readonly requestBodyReceived: (request: FastifyRequest) => void;
  readonly trackHandler: (handler: RouteHandlerMethod) => RouteHandlerMethod;
} {
  const requests = new Map<string, RequestAdmissionLifetime>();
  const requireLifetime = (request: FastifyRequest): RequestAdmissionLifetime => {
    const tracked = requests.get(request.id);
    if (tracked === undefined) throw new ApplicationAdmissionCancelled('signal-after-release');
    return tracked;
  };

  const trackHandler = (handler: RouteHandlerMethod): RouteHandlerMethod =>
    async function (request, reply) {
      const tracked = requireLifetime(request);
      try {
        tracked.startHandler();
        return await handler.call(this, request, reply);
      } finally {
        tracked.finishHandler();
      }
    };
  input.app.addHook('onRoute', (route) => {
    route.handler = trackHandler(route.handler);
  });

  input.app.addHook('onRequest', async (request, reply) => {
    const tracked = new RequestAdmissionLifetime(request, reply, (leaseAcquired) => {
      requests.delete(request.id);
      if (leaseAcquired) input.admissionGate.leave(request.id);
    });
    requests.set(request.id, tracked);
    tracked.checkTransport();
  });
  // Route-owned pure header hooks run before this phase. Parsing and every
  // session, configuration or domain access still require this same lease.
  input.app.addHook('preParsing', async (request, _reply, payload) => {
    const tracked = requireLifetime(request);
    try {
      tracked.beginAdmission();
      const leaseRequired = input.isStaticRead?.(request) !== true;
      if (leaseRequired) {
        await input.admissionGate.enter(
          request.id,
          request.method === 'GET' || request.method === 'HEAD' ? 'READ' : 'MUTATION',
          tracked.controller.signal,
          undefined,
          input.isBackupStatusRead?.(request) === true ? 'BACKUP_STATUS' : undefined,
        );
      }
      tracked.entered(leaseRequired);
      return payload;
    } catch (error) {
      tracked.entryFailed();
      throw error;
    }
  });
  input.app.addHook('preHandler', async (request) => {
    const tracked = requests.get(request.id);
    if ((request.method === 'GET' || request.method === 'HEAD') && hasRequestBody(request)) await tracked?.receiveIgnoredReadBody();
    // Multipart's parser hands the stream to the original route consumer.
    if (request.isMultipart?.() !== true) tracked?.bodyReceived();
  });
  input.app.addHook('onSend', async (request, _reply, payload) => {
    requests.get(request.id)?.beforeHandlerFailed();
    return payload;
  });
  input.app.addHook('onError', async (request) => {
    requests.get(request.id)?.beforeHandlerFailed();
  });

  return Object.freeze({
    requestSignal: (request: FastifyRequest): AbortSignal => requireLifetime(request).controller.signal,
    requestBodyReceived: (request: FastifyRequest): void => requireLifetime(request).bodyReceived(),
    trackHandler,
  });
}
