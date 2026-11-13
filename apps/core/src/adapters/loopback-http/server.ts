import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import fastifyMultipart from '@fastify/multipart';
import { AGENT_CONNECTOR_WIRE_MAX_BYTES } from '@sapilume/contracts/agent-connector-contract';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { config } from '../../config.js';
import { FILE_MAX_SIZE_MIB_MAX } from '../../modules/source-evidence/source-evidence-contract.js';
import { synchronizeEvolutionAttention } from '../../support/evolution-attention-projection.js';
import { registerCodexExtensionRoutes } from '../codex/codex-extension-routes.js';
import { registerAgentConnectorRoutes } from './agent-connector-routes.js';
import { registerAgentRuntimeRoutes } from './agent-runtime-routes.js';
import { installApplicationAdmissionTransport } from './application-admission.js';
import { registerAutonomyRoutes } from './autonomy-routes.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import { registerCapabilityLearningRoutes } from './capability-learning-routes.js';
import { registerCapabilityRoutes } from './capability-routes.js';
import { registerContextRoutes } from './context-routes.js';
import { ControlCenterSessionSchema, WEB_SESSION_HEADER } from './contracts/system.js';
import { registerConversationHistoryRoutes } from './conversation-history-routes.js';
import { registerDataLifecycleRoutes } from './data-lifecycle-routes.js';
import { registerDiagnosticsRoutes } from './diagnostics-routes.js';
import { registerDirectoryBindingRoutes } from './directory-bindings-routes.js';
import { registerDiscoveryRoutes } from './discovery-routes.js';
import { registerEvolutionRoutes } from './evolution-routes.js';
import { registerExportRoutes } from './export-routes.js';
import { registerHiveRoutes } from './hive-routes.js';
import { registerJudgmentRoutes } from './judgment-routes.js';
import { registerPortableArchiveRoutes } from './portable-archive-routes.js';
import { registerPortableRestoreRoutes } from './portable-restore-routes.js';
import { registerProblemAssociationRoutes } from './problem-association-routes.js';
import type { ControlCenterRouteContext } from './route-context.js';
import type { ControlCenterServerOptions } from './server-dependencies.js';
import { registerSourcesRoutes } from './sources-routes.js';
import { registerSystemRoutes } from './system-routes.js';
import { registerUserControlRoutes } from './user-control-routes.js';
import { registerWorkshopRoutes } from './workshop-routes.js';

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

function sendError(reply: FastifyReply, statusCode: number, code: string, details?: Record<string, unknown>): FastifyReply {
  return reply.code(statusCode).send({ error: details === undefined ? { code } : { code, details } });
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

  const app = Fastify({ logger: false, bodyLimit: AGENT_CONNECTOR_WIRE_MAX_BYTES });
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
  const admissionGate = options.admissionGate;
  const uiRoot = resolve(options.uiDir);
  const canonicalHost = `${options.canonicalHostname}:${options.port}`.toLowerCase();
  const canonicalOrigin = `http://${canonicalHost}`;
  const canonicalAddress = `${canonicalOrigin}/`;
  const directLoopbackHosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`, `[::1]:${options.port}`]);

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
    const directControlPath = path === '/health/live' || path === '/api/v1/session/open-ticket' || path.startsWith('/internal/v2/');
    if (!host || (host !== canonicalHost && !(directControlPath && directLoopbackHosts.has(host)))) {
      reply.header('connection', 'close');
      sendError(reply, 403, 'HOST_NOT_ALLOWED');
      return;
    }
    const rejection = requestHeaderRejection(app, request, path, canonicalOrigin);
    if (rejection !== null) {
      reply.header('connection', 'close');
      sendError(reply, rejection.statusCode, rejection.code);
      return;
    }
    done();
  });

  const admissionTransport = installApplicationAdmissionTransport({
    app,
    admissionGate,
    isBackupStatusRead: (request) => request.routeOptions.url === '/api/v1/backup/status' && (request.method === 'GET' || request.method === 'HEAD'),
    // The root and this server's fallback only serve files; they retain the
    // request lifetime without waiting for a database that they never access.
    isStaticRead: (request) =>
      (request.method === 'GET' || request.method === 'HEAD') && (request.routeOptions.url === '/' || request.routeOptions.url === undefined),
  });
  const requestSignal = admissionTransport.requestSignal;

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.headers({
      'content-security-policy': CONTROL_CENTER_CONTENT_SECURITY_POLICY,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    return payload;
  });

  // Database-backed session and CSRF checks run inside the admitted lease.
  app.addHook('preHandler', (request, reply, done) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
      done();
      return;
    }
    const path = requestPath(request);
    // Internal connector routes carry their own credential checks and never
    // accept browser session headers; they bypass the web write guard entirely.
    if (path.startsWith('/internal/v2/') || path === '/api/v1/session/open-ticket' || path === '/api/v1/session/bootstrap') {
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
    synchronizeEvolutionAttention(options.evolution, options.needsAttention);
    const readModels = options.readModelStatus.all();
    const userControl = options.userControl.getState();
    return ControlCenterSessionSchema.parse({
      sessionId: session.sessionId,
      csrfToken: session.csrfToken,
      installationId: options.installationId,
      platform: options.platform,
      userControl,
      dataUses: dataUseOverviews(options.dataLifecycle),
      agents: options.agentGateway.listSessionCatalog(),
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

  registerAgentConnectorRoutes({
    app,
    options: {
      connectorBootstrapCredential: options.connectorBootstrapCredential,
      connectorFor: (agentType) => options.agentGateway.connectorFor(agentType),
      retireSessionObservation: (request) =>
        request.agentType === options.codexAdapter.descriptor().agentType ? options.sessionEndWatcher.cancel(request) : Promise.resolve(),
    },
    requestSignal,
    sendError,
  });
  registerCodexExtensionRoutes({
    app,
    options,
    sendError,
  });

  const controlCenterRoutes: ControlCenterRouteContext = {
    app,
    options,
    canonicalAddress,
    webSessionToken,
    sessionPayload,
    requireWebSession,
    requestSignal,
    requestBodyReceived: admissionTransport.requestBodyReceived,
    runMutationExclusive: (requestId, operation) => admissionGate.runExclusive(requestId, 'MUTATION', operation),
    runRestoreExclusive: (requestId, operation) => admissionGate.runExclusive(requestId, 'ALL', operation),
    sendError,
  };

  registerSystemRoutes(controlCenterRoutes);
  registerDiagnosticsRoutes(controlCenterRoutes);
  registerUserControlRoutes(controlCenterRoutes);
  registerAutonomyRoutes(controlCenterRoutes);
  registerDataLifecycleRoutes(controlCenterRoutes);
  registerEvolutionRoutes(controlCenterRoutes);
  registerAgentRuntimeRoutes(controlCenterRoutes);
  registerDiscoveryRoutes(controlCenterRoutes);
  registerSourcesRoutes(controlCenterRoutes);
  registerDirectoryBindingRoutes(controlCenterRoutes);
  registerConversationHistoryRoutes(controlCenterRoutes);
  registerExportRoutes(controlCenterRoutes);
  registerPortableArchiveRoutes(controlCenterRoutes);
  registerPortableRestoreRoutes(controlCenterRoutes);
  registerWorkshopRoutes(controlCenterRoutes);
  registerCapabilityRoutes(controlCenterRoutes);
  registerProblemAssociationRoutes(controlCenterRoutes);
  registerCapabilityLearningRoutes(controlCenterRoutes);
  registerJudgmentRoutes(controlCenterRoutes);
  registerHiveRoutes(controlCenterRoutes);
  registerContextRoutes(controlCenterRoutes);

  app.setNotFoundHandler(
    admissionTransport.trackHandler((request, reply) => {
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
        return serveStaticFile(staticFile, reply, pathname.startsWith('/assets/'));
      }

      if (!isBrowserNavigation(request, pathname)) {
        sendError(reply, 404, 'NOT_FOUND');
        return;
      }
      return serveUiEntry(uiRoot, reply);
    }),
  );

  app.get('/', (_request, reply) => serveUiEntry(uiRoot, reply));

  return app;
}

/** Header/route facts only: no session, configuration or other database reads. */
function requestHeaderRejection(
  app: FastifyInstance,
  request: FastifyRequest,
  path: string,
  canonicalOrigin: string,
): { statusCode: number; code: string } | null {
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (request.routeOptions.url === undefined) {
    const pathname = decodeRequestPathname(new URL(request.url, 'http://localhost').pathname);
    if (!read || pathname === null || isInReservedNamespace(pathname, NON_STATIC_CONTROL_CENTER_PATHS)) {
      return { statusCode: 404, code: 'NOT_FOUND' };
    }
  }
  if (!read && request.method !== 'OPTIONS' && !path.startsWith('/internal/v2/')) {
    if (!path.startsWith('/api/')) return { statusCode: 404, code: 'NOT_FOUND' };
    const origin = request.headers.origin;
    const allowed = path === '/api/v1/session/open-ticket' ? origin === undefined : origin?.toLowerCase() === canonicalOrigin;
    if (!allowed) return { statusCode: 403, code: 'ORIGIN_NOT_ALLOWED' };
  }
  if (read) return null;
  const contentType = request.headers['content-type'];
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  const length = request.headers['content-length'];
  const hasBody = request.headers['transfer-encoding'] !== undefined || (length !== undefined && Number(length) > 0);
  if (hasBody && (mediaType === undefined || !app.hasContentTypeParser(mediaType))) {
    return { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' };
  }
  // Multipart has its own existing file/field/part limits, including files
  // larger than the JSON wire budget. Never apply that budget to an upload.
  if (mediaType !== 'multipart/form-data' && length !== undefined && Number(length) > request.routeOptions.bodyLimit) {
    return { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE' };
  }
  return null;
}

function resolveStaticFile(uiRoot: string, pathname: string): string | null {
  const candidate = resolve(uiRoot, pathname.replace(/^\/+/, ''));
  if (!candidate.startsWith(uiRoot + sep) || !existsSync(candidate) || !statSync(candidate).isFile()) {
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

function isInReservedNamespace(pathname: string, namespaces: readonly string[]): boolean {
  return namespaces.some((reserved) => pathname === reserved || pathname.startsWith(`${reserved}/`));
}

function acceptsHtml(header: string): boolean {
  return header.split(',').some((range) => {
    const [mediaType, ...parameters] = range.split(';').map((part) => part.trim());
    if (mediaType?.toLowerCase() !== 'text/html') {
      return false;
    }
    const quality = parameters.map((parameter) => /^q\s*=\s*(.+)$/i.exec(parameter)).find((match) => match !== null);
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
    return reply.code(503).type('text/plain; charset=utf-8').send('Control Center UI has not been built yet (apps/control-center/dist missing).');
  }
  return serveStaticFile(entry, reply);
}

function serveStaticFile(filePath: string, reply: FastifyReply, immutable = false): FastifyReply {
  if (!existsSync(filePath)) {
    return reply.code(503).type('text/plain; charset=utf-8').send('Control Center UI has not been built yet (apps/control-center/dist missing).');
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
