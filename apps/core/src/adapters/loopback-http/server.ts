import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import { timingSafeEqual } from 'node:crypto';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import {
  ControlCenterSessionSchema,
  WEB_SESSION_HEADER,
} from './contracts/system.js';
import { registerConnectorRoutes } from './connector-routes.js';
import { registerContextRoutes } from './context-routes.js';
import { registerDataLifecycleRoutes } from './data-lifecycle-routes.js';
import { registerDiscoveryRoutes } from './discovery-routes.js';
import { registerHiveRoutes } from './hive-routes.js';
import type { ControlCenterRouteContext } from './route-context.js';
import { registerSourcesRoutes } from './sources-routes.js';
import { registerDirectoryBindingRoutes } from './directory-bindings-routes.js';
import { registerConversationHistoryRoutes } from './conversation-history-routes.js';
import { registerExportRoutes } from './export-routes.js';
import { registerSystemRoutes } from './system-routes.js';
import { registerUserControlRoutes } from './user-control-routes.js';
import { registerWorkshopRoutes } from './workshop-routes.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import { RequestQuiescenceGate } from '../../support/request-quiescence.js';
import { config } from '../../config.js';
import { FILE_MAX_SIZE_MIB_MAX } from '../../modules/source-evidence/source-evidence-contract.js';
import type { ControlCenterServerOptions } from './server-dependencies.js';

export type { BackupRestoreRoutes, ControlCenterServerOptions } from './server-dependencies.js';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);
const CONTROL_CENTER_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "script-src 'self'",
  // React's bounded layout styles and Canvas sizing currently use style
  // attributes. Script execution remains nonce-free and strictly self-only.
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "worker-src 'none'",
  "manifest-src 'self'",
  "form-action 'self'",
].join('; ');

export class NonLoopbackBindRejected extends Error {
  readonly code = 'NON_LOOPBACK_BIND_REJECTED';
  constructor(host: string) {
    super(`refusing to bind Control Center to non-loopback host: ${host}`);
    this.name = 'NonLoopbackBindRejected';
  }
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

const RESERVED_CONTROL_CENTER_PATHS = ['/api', '/health', '/internal', '/assets'] as const;
const NON_STATIC_CONTROL_CENTER_PATHS = ['/api', '/health', '/internal'] as const;

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  details?: Record<string, unknown>,
): FastifyReply {
  return reply
    .code(statusCode)
    .send({ error: details === undefined ? { code } : { code, details } });
}

/**
 * Fastify loopback server: browser API (session + CSRF + Host/Origin),
 * liveness probe and the static Control Center build. It opens no CORS and
 * listens on no LAN address. Only a short-lived one-time ticket is placed in
 * a URL fragment; installation and session credentials never enter URLs.
 */
export function buildControlCenterServer(options: ControlCenterServerOptions): FastifyInstance {
  if (!LOOPBACK_HOSTS.has(options.host)) {
    throw new NonLoopbackBindRejected(options.host);
  }

  const app = Fastify({ logger: false });
  // Bounded multipart for the manual file import. The registered byte limit
  // is the catalog hard boundary; the HOT effective limit is enforced by the
  // application against the streamed bytes. No parser is written by hand.
  void app.register(fastifyMultipart, {
    limits: {
      fileSize: FILE_MAX_SIZE_MIB_MAX * 1024 * 1024,
      files: 1,
      fields: config.importMultipartMaxFields.value,
      fieldSize: config.importMultipartMaxFieldSizeBytes.value,
      parts: config.importMultipartMaxParts.value,
    },
  });
  const requestGate = options.requestGate ?? new RequestQuiescenceGate();
  const requestAbortControllers = new Map<
    string,
    { controller: AbortController; removeListeners: () => void }
  >();
  const uiRoot = resolve(options.uiDir);
  const canonicalHost = `${options.canonicalHostname}:${options.port}`.toLowerCase();
  const canonicalOrigin = `http://${canonicalHost}`;
  const canonicalAddress = `${canonicalOrigin}/`;
  const directLoopbackHosts = new Set([
    `127.0.0.1:${options.port}`,
    `localhost:${options.port}`,
    `[::1]:${options.port}`,
  ]);

  const requestPath = (request: FastifyRequest): string => request.url.split('?', 1)[0] ?? '';
  const webSessionToken = (request: FastifyRequest): string | undefined => {
    const header = request.headers[WEB_SESSION_HEADER];
    return Array.isArray(header) ? header[0] : header;
  };

  // DNS-rebinding guard: browser content is only served on the installation-
  // scoped hostname. Direct loopback hosts are limited to liveness, the
  // credential-protected launcher handoff and the credential-protected
  // connector bootstrap routes.
  app.addHook('onRequest', (request, reply, done) => {
    const host = request.headers.host?.toLowerCase();
    const path = requestPath(request);
    const directControlPath =
      path === '/health/live' ||
      path === '/api/v1/session/open-ticket' ||
      path.startsWith('/internal/v1/');
    if (
      !host ||
      (host !== canonicalHost && !(directControlPath && directLoopbackHosts.has(host)))
    ) {
      sendError(reply, 403, 'HOST_NOT_ALLOWED');
      return;
    }
    done();
  });

  const releaseRequestLease = (request: FastifyRequest): void => {
    const tracked = requestAbortControllers.get(request.id);
    if (tracked !== undefined) {
      tracked.removeListeners();
      requestAbortControllers.delete(request.id);
    }
    requestGate.leave(request.id);
  };
  const requestSignal = (request: FastifyRequest): AbortSignal => {
    const tracked = requestAbortControllers.get(request.id);
    if (tracked === undefined) throw new Error('request cancellation scope is unavailable');
    return tracked.controller.signal;
  };

  app.addHook('onRequest', async (request, reply) => {
    // Progress is in-memory composition state and must remain observable while
    // restore has quiesced every database-backed request.
    if (requestPath(request) === '/api/v1/backup/status') return;
    const controller = new AbortController();
    const onDisconnected = (): void => {
      // Cancellation reaches both a request waiting at the gate and an active
      // handler. The lease stays held until onSend so restore cannot close the
      // SQLite handle while that handler unwinds.
      if (!reply.raw.writableEnded) controller.abort();
    };
    const removeListeners = (): void => {
      request.raw.off('aborted', onDisconnected);
      reply.raw.off('close', onDisconnected);
    };
    requestAbortControllers.set(request.id, { controller, removeListeners });
    request.raw.once('aborted', onDisconnected);
    reply.raw.once('close', onDisconnected);
    try {
      await requestGate.enter(request.id, controller.signal);
    } catch (error) {
      releaseRequestLease(request);
      throw error;
    }
  });
  // Fastify still runs onSend when an aborted async handler eventually
  // resolves, while onResponse is intentionally skipped. This is therefore
  // the earliest lifecycle point at which the handler's database work is
  // known to be complete on both connected and disconnected requests.
  app.addHook('onSend', async (request, reply, payload) => {
    reply.headers({
      'content-security-policy': CONTROL_CENTER_CONTENT_SECURITY_POLICY,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    releaseRequestLease(request);
    return payload;
  });
  app.addHook('onResponse', async (request) => {
    releaseRequestLease(request);
  });
  app.addHook('onError', async (request) => {
    releaseRequestLease(request);
  });

  // Write guard: valid web session + per-session CSRF token + Origin check.
  app.addHook('preHandler', (request, reply, done) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
      done();
      return;
    }
    const path = requestPath(request);
    // Internal connector routes carry their own credential checks and never
    // accept browser session headers; they bypass the web write guard entirely.
    if (path.startsWith('/internal/v1/')) {
      done();
      return;
    }
    if (!path.startsWith('/api/')) {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    const origin = request.headers.origin;
    if (path === '/api/v1/session/open-ticket') {
      if (origin !== undefined) {
        sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        return;
      }
      done();
      return;
    }
    if (origin === undefined || origin.toLowerCase() !== canonicalOrigin) {
      sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
      return;
    }
    if (path === '/api/v1/session/bootstrap') {
      done();
      return;
    }
    const session = options.sessions.verify(webSessionToken(request));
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

  const sessionPayload = (session: { sessionId: string; csrfToken: string }) => {
    const readModels = options.readModelStatus.all();
    return ControlCenterSessionSchema.parse({
      sessionId: session.sessionId,
      csrfToken: session.csrfToken,
      installationId: options.installationId,
      userControl: options.userControl.getState(),
      dataUses: dataUseOverviews(options.dataLifecycle),
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.pageOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
      readModels,
      controlCenterAddress: canonicalAddress,
    });
  };

  const requireWebSession = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (options.sessions.verify(webSessionToken(request)) === null) {
      sendError(reply, 401, 'WEB_SESSION_INVALID');
      return false;
    }
    return true;
  };

  app.get('/health/live', async () => ({ status: 'ok' as const, runtimeId: options.runtimeId }));

  const checkConnectorBootstrap = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const credentialHeader = request.headers['x-sapilume-connector-bootstrap'];
    const provided = Array.isArray(credentialHeader) ? credentialHeader[0] : credentialHeader;
    const expected = Buffer.from(options.connectorBootstrapCredential, 'utf8');
    const providedBuffer = Buffer.from(provided ?? '', 'utf8');
    if (providedBuffer.length !== expected.length || !timingSafeEqual(providedBuffer, expected)) {
      sendError(reply, 401, 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID');
      return false;
    }
    return checkContractVersion(request, reply);
  };

  const checkContractVersion = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const versionHeader = request.headers['x-sapilume-contract-version'];
    const providedVersion = Array.isArray(versionHeader) ? versionHeader[0] : versionHeader;
    if (providedVersion !== String(CONNECTOR_CONTRACT_VERSION)) {
      sendError(reply, 409, 'CONNECTOR_CONTRACT_VERSION_MISMATCH');
      return false;
    }
    return true;
  };

  registerConnectorRoutes({
    app,
    options,
    checkConnectorBootstrap,
    checkContractVersion,
    sendError,
    requestSignal,
  });


  const controlCenterRoutes: ControlCenterRouteContext = {
    app,
    options,
    canonicalAddress,
    webSessionToken,
    sessionPayload,
    requireWebSession,
    requestSignal,
    runRestoreExclusive: (requestId, operation) =>
      requestGate.runExclusive(requestId, operation),
    sendError,
  };

  registerSystemRoutes(controlCenterRoutes);
  registerUserControlRoutes(controlCenterRoutes);
  registerDataLifecycleRoutes(controlCenterRoutes);
  registerDiscoveryRoutes(controlCenterRoutes);
  registerSourcesRoutes(controlCenterRoutes);
  registerDirectoryBindingRoutes(controlCenterRoutes);
  registerConversationHistoryRoutes(controlCenterRoutes);
  registerExportRoutes(controlCenterRoutes);
  registerWorkshopRoutes(controlCenterRoutes);
  registerHiveRoutes(controlCenterRoutes);
  registerContextRoutes(controlCenterRoutes);


  app.setNotFoundHandler((request, reply) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }

    const pathname = decodeRequestPathname(new URL(request.url, 'http://localhost').pathname);
    if (pathname === null) {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    if (isInReservedNamespace(pathname, NON_STATIC_CONTROL_CENTER_PATHS)) {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    const staticFile = resolveStaticFile(uiRoot, pathname);
    if (staticFile !== null) {
      serveStaticFile(staticFile, reply, pathname.startsWith('/assets/'));
      return;
    }

    if (!isBrowserNavigation(request, pathname)) {
      sendError(reply, 404, 'NOT_FOUND');
      return;
    }
    serveUiEntry(uiRoot, reply);
  });

  app.get('/', (_request, reply) => {
    serveUiEntry(uiRoot, reply);
  });

  return app;
}

function resolveStaticFile(uiRoot: string, pathname: string): string | null {
  const candidate = resolve(uiRoot, pathname.replace(/^\/+/, ''));
  if (
    !candidate.startsWith(uiRoot + sep) ||
    !existsSync(candidate) ||
    !statSync(candidate).isFile()
  ) {
    return null;
  }
  try {
    const realRoot = realpathSync(uiRoot);
    const realCandidate = realpathSync(candidate);
    return realCandidate.startsWith(realRoot + sep) ? realCandidate : null;
  } catch {
    return null;
  }
}

function decodeRequestPathname(pathname: string): string | null {
  let decoded = pathname;
  for (let pass = 0; pass < 4; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) return decoded.includes('\0') ? null : decoded;
    decoded = next;
  }
  try {
    return decodeURIComponent(decoded) === decoded && !decoded.includes('\0') ? decoded : null;
  } catch {
    return null;
  }
}

function isBrowserNavigation(request: FastifyRequest, pathname: string): boolean {
  const accept = request.headers.accept;
  if (typeof accept !== 'string' || !acceptsHtml(accept)) {
    return false;
  }
  if (extname(pathname) !== '') {
    return false;
  }
  return !isInReservedNamespace(pathname, RESERVED_CONTROL_CENTER_PATHS);
}

function isInReservedNamespace(
  pathname: string,
  namespaces: readonly string[],
): boolean {
  return namespaces.some(
    (reserved) => pathname === reserved || pathname.startsWith(`${reserved}/`),
  );
}

function acceptsHtml(header: string): boolean {
  return header.split(',').some((range) => {
    const [mediaType, ...parameters] = range.split(';').map((part) => part.trim());
    if (mediaType?.toLowerCase() !== 'text/html') {
      return false;
    }
    const quality = parameters
      .map((parameter) => /^q\s*=\s*(.+)$/i.exec(parameter))
      .find((match) => match !== null);
    if (quality === undefined || quality === null) {
      return true;
    }
    const value = Number(quality[1]);
    return Number.isFinite(value) && value > 0;
  });
}

function serveUiEntry(uiRoot: string, reply: FastifyReply): FastifyReply {
  const entry = resolveStaticFile(uiRoot, '/index.html');
  if (entry === null) {
    return reply
      .code(503)
      .type('text/plain; charset=utf-8')
      .send('Control Center UI has not been built yet (apps/control-center/dist missing).');
  }
  return serveStaticFile(entry, reply);
}

function serveStaticFile(filePath: string, reply: FastifyReply, immutable = false): FastifyReply {
  if (!existsSync(filePath)) {
    return reply
      .code(503)
      .type('text/plain; charset=utf-8')
      .send('Control Center UI has not been built yet (apps/control-center/dist missing).');
  }
  reply.type(CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream');
  // Vite emits content-addressed files under /assets. Immutable caching lets a
  // browser reload the Hive shell from its local bundle cache while index.html
  // remains revalidated and therefore still discovers a newly deployed build.
  if (immutable) {
    reply.header('cache-control', 'public, max-age=31536000, immutable');
  }
  return reply.send(createReadStream(filePath));
}
