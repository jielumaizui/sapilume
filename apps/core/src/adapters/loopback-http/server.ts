import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { WebSessionStore } from '../../composition/web-sessions.js';
import {
  isLocale,
  isOnboardingStep,
  type UserControl,
  type UserControlState,
} from '../../modules/user-control/user-control.js';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

export class NonLoopbackBindRejected extends Error {
  readonly code = 'NON_LOOPBACK_BIND_REJECTED';
  constructor(host: string) {
    super(`refusing to bind Control Center to non-loopback host: ${host}`);
    this.name = 'NonLoopbackBindRejected';
  }
}

export interface ControlCenterServerOptions {
  host: string;
  port: number;
  sessions: WebSessionStore;
  userControl: UserControl;
  uiDir: string;
  cookieName: string;
  sessionTtlMs: number;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function sendError(reply: FastifyReply, statusCode: number, code: string): FastifyReply {
  return reply.code(statusCode).send({ error: { code } });
}

function toPreferences(state: UserControlState) {
  return {
    locale: state.locale,
    onboardingCompleted: state.onboardingCompleted,
    onboardingStep: state.onboardingStep,
  };
}

function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=');
    if (rawKey === name) {
      return rest.join('=');
    }
  }
  return undefined;
}

/**
 * Fastify loopback server: browser API (session + CSRF + Host/Origin),
 * liveness probe and the static Control Center build. Nothing here opens
 * CORS, listens on LAN addresses or puts secrets into URLs.
 */
export function buildControlCenterServer(options: ControlCenterServerOptions): FastifyInstance {
  if (!LOOPBACK_HOSTS.has(options.host)) {
    throw new NonLoopbackBindRejected(options.host);
  }

  const app = Fastify({ logger: false });
  const uiRoot = resolve(options.uiDir);

  const allowedHosts = new Set([
    `127.0.0.1:${options.port}`,
    `localhost:${options.port}`,
    `[::1]:${options.port}`,
  ]);
  const allowedOrigins = new Set([
    `http://127.0.0.1:${options.port}`,
    `http://localhost:${options.port}`,
    `http://[::1]:${options.port}`,
  ]);

  // DNS-rebinding guard: only the canonical loopback Host values are served.
  app.addHook('onRequest', (request, reply, done) => {
    const host = request.headers.host?.toLowerCase();
    if (!host || !allowedHosts.has(host)) {
      sendError(reply, 403, 'HOST_NOT_ALLOWED');
      return;
    }
    done();
  });

  // Write guard: valid web session + per-session CSRF token + Origin check.
  app.addHook('preHandler', (request, reply, done) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
      done();
      return;
    }
    if (!request.url.startsWith('/api/')) {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) {
      sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
      return;
    }
    const session = options.sessions.verify(
      parseCookieHeader(request.headers.cookie, options.cookieName),
    );
    if (!session) {
      sendError(reply, 401, 'WEB_SESSION_INVALID');
      return;
    }
    if (!options.sessions.verifyCsrfToken(session, request.headers['x-sapilume-csrf'])) {
      sendError(reply, 403, 'CSRF_TOKEN_MISMATCH');
      return;
    }
    done();
  });

  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/api/v1/session', async (request, reply) => {
    const existing = options.sessions.verify(
      parseCookieHeader(request.headers.cookie, options.cookieName),
    );
    let sessionId: string;
    let csrfToken: string;
    if (existing) {
      // Cookie recovery keeps the stable session; only the CSRF token is
      // rotated (stored hashed, so the SPA gets a fresh one rather than us
      // ever persisting it in clear). No new cookie is set.
      sessionId = existing.sessionId;
      csrfToken = options.sessions.rotateCsrfToken(existing.sessionId);
    } else {
      const issued = options.sessions.issue();
      sessionId = issued.sessionId;
      csrfToken = issued.csrfToken;
      reply.header(
        'set-cookie',
        `${options.cookieName}=${issued.sessionId}.${issued.secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(
          options.sessionTtlMs / 1000,
        )}`,
      );
    }
    const state = options.userControl.getState();
    return {
      sessionId,
      csrfToken,
      preferences: toPreferences(state),
      controlCenterAddress: `http://127.0.0.1:${options.port}/`,
    };
  });

  app.post('/api/v1/user-control/locale', async (request, reply) => {
    const body = request.body as unknown;
    const locale =
      typeof body === 'object' && body !== null ? (body as { locale?: unknown }).locale : undefined;
    if (!isLocale(locale)) {
      return sendError(reply, 400, 'LOCALE_INVALID');
    }
    return { preferences: toPreferences(options.userControl.setLocale(locale)) };
  });

  app.post('/api/v1/user-control/onboarding/step', async (request, reply) => {
    const body = request.body as unknown;
    const step =
      typeof body === 'object' && body !== null ? (body as { step?: unknown }).step : undefined;
    if (!isOnboardingStep(step) || step === 'done') {
      return sendError(reply, 400, 'ONBOARDING_STEP_INVALID');
    }
    return { preferences: toPreferences(options.userControl.setOnboardingStep(step)) };
  });

  app.post('/api/v1/user-control/onboarding/complete', async () => {
    return { preferences: toPreferences(options.userControl.completeOnboarding()) };
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    if (request.url.startsWith('/api/')) {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    serveStatic(uiRoot, request, reply);
  });

  app.get('/', (_request, reply) => {
    serveStatic(uiRoot, undefined, reply);
  });

  return app;
}

function serveStatic(
  uiRoot: string,
  request: FastifyRequest | undefined,
  reply: FastifyReply,
): FastifyReply {
  const rawPath = request === undefined ? '/' : new URL(request.url, 'http://localhost').pathname;
  const relative = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
  const candidate = normalize(join(uiRoot, relative));
  const filePath =
    candidate.startsWith(uiRoot + sep) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(uiRoot, 'index.html');
  if (!existsSync(filePath)) {
    return reply
      .code(503)
      .type('text/plain; charset=utf-8')
      .send('Control Center UI has not been built yet (apps/control-center/dist missing).');
  }
  reply.type(CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream');
  return reply.send(createReadStream(filePath));
}
