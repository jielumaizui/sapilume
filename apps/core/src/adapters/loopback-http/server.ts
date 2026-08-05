import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { z } from 'zod';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import {
  BootstrapHandshakeRequestSchema,
  BootstrapHandshakeResponseSchema,
  CONNECTOR_CONTRACT_VERSION,
  ConnectorStatusResponseSchema,
  ExchangeHandshakeRequestSchema,
  ExchangeHandshakeResponseSchema,
  ExchangePreflightRequestSchema,
  ExchangePreflightResponseSchema,
  ConnectorAcceptanceSchema,
  ConnectorEventEnvelopeSchema,
  ContextDeliveryRequestSchema,
  ContextDeliveryResponseSchema,
} from '@sapilume/contracts/connector-contract';
import {
  AgentsCommandResponseSchema,
  BackupCreateCommandSchema,
  BackupCreateResponseSchema,
  BackupRestoreCommandSchema,
  BackupRestoreResponseSchema,
  ControlCenterOpenTicketResponseSchema,
  ControlCenterSessionSchema,
} from './control-center-contract.js';
import {
  BackupArchiveIncompatible,
  BackupArchiveInvalid,
  BackupKeyInvalid,
  BackupKeyMissing,
} from '../../composition/backup-archive.js';
import {
  BackupPathInvalid,
  BackupOperationInProgress,
  RestoreMayReintroduceOldData,
  RestoreSwitchFailed,
  type BackupCreateResult,
  type BackupRestorePreview,
} from '../../composition/backup-restore.js';
import {
  openTicketUrl,
  type WebSessionBootstrap,
} from '../../composition/web-session-bootstrap.js';
import type { WebSessions } from '../../composition/web-sessions.js';
import type { ActivityLog } from '../../support/activity-log.js';
import type { DiagnosticsReadModel } from '../../support/diagnostics-read-model.js';
import type { NeedsAttention } from '../../support/needs-attention.js';
import {
  AgentBindingInvalid,
  AgentConnectionDisabled,
  LocalAgentGatewayNotSynced,
  type LocalAgentGateway,
} from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import type { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  AgentRegistrationUnknown,
  ProjectNameConflict,
  ProjectNameInvalid,
  ProjectUnknown,
  UserControlStateCorrupt,
  UserControlTransitionInvalid,
  type UserControl,
  type UserControlState,
} from '../../modules/user-control/user-control.js';
import {
  AgentDefaultProjectCommandSchema,
  AgentPreferenceCommandSchema,
  AgentProjectMappingCommandSchema,
  AgentProjectMappingRemoveCommandSchema,
  AgentRebindCommandSchema,
  ProjectCommandResponseSchema,
  ProjectCreateCommandSchema,
  ProjectRenameCommandSchema,
  ProjectSelectCommandSchema,
  UserControlCommandResponseSchema,
  UserControlEmptyCommandSchema,
  UserControlLocaleCommandSchema,
} from '../../modules/user-control/user-control-contract.js';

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
  sessions: WebSessions;
  userControl: UserControl;
  dataLifecycle: DataLifecycle;
  agentGateway: LocalAgentGateway;
  uiDir: string;
  cookieName: string;
  sessionTtlMs: number;
  canonicalHostname: string;
  sessionBootstrap: WebSessionBootstrap;
  connectorBootstrapCredential: string;
  needsAttention: NeedsAttention;
  activityLog: ActivityLog;
  diagnosticsReadModel: DiagnosticsReadModel;
  backupRestore: BackupRestoreRoutes;
}

/**
 * The backup/restore use cases the composition root wires in. Restore swaps
 * the stack these handlers read, so the options object is mutated in place
 * by the composition root after a successful switch.
 */
export interface BackupRestoreRoutes {
  create(input: { destinationPath?: string | undefined }): Promise<BackupCreateResult>;
  restore(input: {
    path: string;
    confirmReintroduceOldData?: boolean | undefined;
  }): Promise<{ restored: true; backup: BackupRestorePreview }>;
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

/** Maps typed backup/restore failures; returns undefined for unexpected ones. */
function backupErrorResponse(reply: FastifyReply, error: unknown): FastifyReply | undefined {
  if (error instanceof BackupPathInvalid || error instanceof BackupArchiveInvalid) {
    return sendError(reply, 400, error.code);
  }
  if (error instanceof BackupKeyMissing || error instanceof BackupKeyInvalid) {
    return sendError(reply, 409, error.code);
  }
  if (error instanceof BackupArchiveIncompatible) {
    return sendError(reply, 409, error.code);
  }
  if (error instanceof RestoreMayReintroduceOldData) {
    return sendError(reply, 409, error.code, { backup: error.backup });
  }
  if (error instanceof RestoreSwitchFailed) {
    return sendError(reply, 500, error.code);
  }
  if (error instanceof BackupOperationInProgress) {
    return sendError(reply, 409, error.code);
  }
  return undefined;
}

function userControlResponse(reply: FastifyReply, operation: () => UserControlState) {
  try {
    return UserControlCommandResponseSchema.parse({ userControl: operation() });
  } catch (error) {
    if (error instanceof UserControlTransitionInvalid) {
      return sendError(reply, 409, error.code);
    }
    if (error instanceof UserControlStateCorrupt) {
      return sendError(reply, 500, error.code);
    }
    throw error;
  }
}

function projectCommandResponse(
  options: ControlCenterServerOptions,
  reply: FastifyReply,
  operation: () => unknown,
) {
  try {
    // The operation result is deliberately discarded: the response re-reads
    // the authoritative state after the write.
    operation();
    return ProjectCommandResponseSchema.parse({
      userControl: options.userControl.getState(),
      projects: options.userControl.listProjects(),
    });
  } catch (error) {
    if (error instanceof ProjectNameInvalid) {
      return sendError(reply, 400, error.code);
    }
    if (error instanceof ProjectNameConflict) {
      return sendError(reply, 409, error.code);
    }
    if (error instanceof ProjectUnknown) {
      return sendError(reply, 404, error.code);
    }
    if (error instanceof UserControlStateCorrupt) {
      return sendError(reply, 500, error.code);
    }
    throw error;
  }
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
 * liveness probe and the static Control Center build. It opens no CORS and
 * listens on no LAN address. Only a short-lived one-time ticket is placed in
 * a URL fragment; the installation credential and cookie never enter URLs.
 */
export function buildControlCenterServer(options: ControlCenterServerOptions): FastifyInstance {
  if (!LOOPBACK_HOSTS.has(options.host)) {
    throw new NonLoopbackBindRejected(options.host);
  }

  const app = Fastify({ logger: false });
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

  // Write guard: valid web session + per-session CSRF token + Origin check.
  app.addHook('preHandler', (request, reply, done) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
      done();
      return;
    }
    const path = requestPath(request);
    // Internal connector routes carry their own credential checks and never
    // accept browser cookies; they bypass the web write guard entirely.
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

  const sessionPayload = (session: { sessionId: string; csrfToken: string }) =>
    ControlCenterSessionSchema.parse({
      sessionId: session.sessionId,
      csrfToken: session.csrfToken,
      userControl: options.userControl.getState(),
      projects: options.userControl.listProjects(),
      dataUses: options.dataLifecycle.getPermissions(),
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
      controlCenterAddress: canonicalAddress,
    });

  app.get('/health/live', async () => ({ status: 'ok' }));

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

  // Internal connector bootstrap routes: no user content, gated by the
  // Keychain-held InstallationBootstrapCredential plus the contract version.
  app.get('/internal/v1/bootstrap/status', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    return ConnectorStatusResponseSchema.parse(options.agentGateway.connectorStatus('codex'));
  });

  app.post('/internal/v1/bootstrap/handshake', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    const parsed = BootstrapHandshakeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      const response = BootstrapHandshakeResponseSchema.parse(
        await options.agentGateway.handleBootstrapHandshake(parsed.data),
      );
      // A successful handshake proves the connector path recovered.
      options.needsAttention.resolveFor('CONNECTOR_GAP', 'codex');
      return response;
    } catch (error) {
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/exchange/handshake', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ExchangeHandshakeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      const result = await options.agentGateway.handleExchangeHandshake(parsed.data, token);
      return ExchangeHandshakeResponseSchema.parse(result);
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof AgentConnectionDisabled) {
        return sendError(reply, 403, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // Durable acceptance of content events (F0-07). The core re-checks
  // everything: binding, preference, resolution, eligibility, tombstones,
  // idempotency and backpressure.
  app.post('/internal/v1/exchange/events', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ConnectorEventEnvelopeSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ConnectorAcceptanceSchema.parse(
        await options.agentGateway.handleExchangeEvent(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // The bounded F0 context seam (F0-08): binding-token authenticated; only
  // CONTEXT_DELIVERY-eligible turns create a coordination record.
  app.post('/internal/v1/exchange/context', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ContextDeliveryRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ContextDeliveryResponseSchema.parse(
        await options.agentGateway.handleContextDelivery(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // The default-deny boundary for connector content events. Content-free by
  // contract: identity and project hints only; denial persists nothing.
  app.post('/internal/v1/exchange/preflight', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ExchangePreflightRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ExchangePreflightResponseSchema.parse(
        await options.agentGateway.handleExchangePreflight(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/session/open-ticket', async (request, reply) => {
    const header = request.headers['x-sapilume-bootstrap'];
    const providedCredential = Array.isArray(header) ? header[0] : header;
    const ticket = options.sessionBootstrap.issueOpenTicket(providedCredential);
    if (!ticket) {
      return sendError(reply, 401, 'WEB_BOOTSTRAP_CREDENTIAL_INVALID');
    }
    return ControlCenterOpenTicketResponseSchema.parse({
      openUrl: openTicketUrl(canonicalAddress, ticket),
    });
  });

  app.post('/api/v1/session/bootstrap', async (request, reply) => {
    const body = request.body as unknown;
    const ticket =
      typeof body === 'object' && body !== null ? (body as { ticket?: unknown }).ticket : undefined;
    if (!options.sessionBootstrap.consumeOpenTicket(ticket)) {
      return sendError(reply, 401, 'WEB_BOOTSTRAP_TICKET_INVALID');
    }
    const issued = options.sessions.issue();
    reply.header(
      'set-cookie',
      `${options.cookieName}=${issued.sessionId}.${issued.secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(
        options.sessionTtlMs / 1000,
      )}`,
    );
    return sessionPayload(issued);
  });

  app.get('/api/v1/session', async (request, reply) => {
    const existing = options.sessions.verify(
      parseCookieHeader(request.headers.cookie, options.cookieName),
    );
    if (!existing) {
      return sendError(
        reply,
        401,
        request.headers.cookie ? 'WEB_SESSION_INVALID' : 'WEB_SESSION_BOOTSTRAP_REQUIRED',
      );
    }
    return sessionPayload(existing);
  });

  app.post('/api/v1/user-control/locale', async (request, reply) => {
    const parsed = UserControlLocaleCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'LOCALE_INVALID');
    }
    return userControlResponse(reply, () => options.userControl.chooseLocale(parsed.data.locale));
  });

  app.post('/api/v1/user-control/onboarding/bookmark', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'ONBOARDING_COMMAND_INVALID');
    }
    return userControlResponse(reply, () => options.userControl.acknowledgeBookmark());
  });

  app.post('/api/v1/user-control/onboarding/complete', async (request, reply) => {
    const parsed = UserControlLocaleCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'LOCALE_INVALID');
    }
    return userControlResponse(reply, () =>
      options.userControl.completeOnboarding(parsed.data.locale),
    );
  });

  app.post('/api/v1/user-control/onboarding/restart', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'ONBOARDING_COMMAND_INVALID');
    }
    return userControlResponse(reply, () => options.userControl.restartOnboarding());
  });

  app.post('/api/v1/user-control/projects', async (request, reply) => {
    const parsed = ProjectCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    }
    return projectCommandResponse(options, reply, () =>
      options.userControl.createProject(parsed.data.name),
    );
  });

  app.post('/api/v1/user-control/projects/rename', async (request, reply) => {
    const parsed = ProjectRenameCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    }
    return projectCommandResponse(options, reply, () =>
      options.userControl.renameProject(parsed.data.projectId, parsed.data.name),
    );
  });

  app.post('/api/v1/user-control/projects/select', async (request, reply) => {
    const parsed = ProjectSelectCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    }
    return projectCommandResponse(options, reply, () =>
      options.userControl.selectProject(parsed.data.projectId),
    );
  });

  app.post('/api/v1/user-control/agents/preference', async (request, reply) => {
    const parsed = AgentPreferenceCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    try {
      const updated = options.userControl.setAgentConnectionPreference(
        parsed.data.agentRegistrationId,
        parsed.data.preference,
      );
      // Closing the switch terminates the current sessions and stops new
      // exchanges; the binding is kept for a later reconnect.
      if (updated.preference === 'disabled') {
        options.agentGateway.handlePreferenceDisabled(updated.agentRegistrationId);
      }
      options.activityLog.record(
        'AGENT_PREFERENCE_CHANGED',
        'agent_registration',
        updated.agentRegistrationId,
        `preference=${updated.preference}`,
      );
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof UserControlStateCorrupt) {
        return sendError(reply, 500, error.code);
      }
      throw error;
    }
    return AgentsCommandResponseSchema.parse({ agents: options.agentGateway.listAgents() });
  });

  app.post('/api/v1/user-control/agents/default-project', async (request, reply) => {
    const parsed = AgentDefaultProjectCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    try {
      options.userControl.setAgentDefaultProject(
        parsed.data.agentRegistrationId,
        parsed.data.projectId,
      );
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ProjectUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof UserControlStateCorrupt) {
        return sendError(reply, 500, error.code);
      }
      throw error;
    }
    return AgentsCommandResponseSchema.parse({ agents: options.agentGateway.listAgents() });
  });

  app.post('/api/v1/user-control/agents/project-mappings', async (request, reply) => {
    const parsed = AgentProjectMappingCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    try {
      options.userControl.upsertAgentProjectMapping(parsed.data);
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown || error instanceof ProjectUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof UserControlStateCorrupt) {
        return sendError(reply, 500, error.code);
      }
      throw error;
    }
    return AgentsCommandResponseSchema.parse({ agents: options.agentGateway.listAgents() });
  });

  app.post('/api/v1/user-control/agents/project-mappings/remove', async (request, reply) => {
    const parsed = AgentProjectMappingRemoveCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    options.userControl.removeAgentProjectMapping(parsed.data.mappingId);
    return AgentsCommandResponseSchema.parse({ agents: options.agentGateway.listAgents() });
  });

  app.post('/api/v1/needs-attention/dismiss', async (request, reply) => {
    const parsed = z.object({ issueId: z.string().min(1) }).strict().safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'NEEDS_ATTENTION_COMMAND_INVALID');
    }
    if (!options.needsAttention.dismiss(parsed.data.issueId)) {
      return sendError(reply, 404, 'NEEDS_ATTENTION_NOT_FOUND');
    }
    options.activityLog.record('NEEDS_ATTENTION_DISMISSED', 'issue', parsed.data.issueId, 'dismissed');
    return { ok: true };
  });

  // Re-probe is read-only: it re-runs the catalog sync without touching any
  // persisted preference.
  app.post('/api/v1/agents/reprobe', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    await options.agentGateway.syncCatalog({ initialDeploymentSync: false });
    options.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex');
    options.activityLog.record('AGENT_REPROBED', 'connector', 'codex', 'catalog re-synced');
    return AgentsCommandResponseSchema.parse({ agents: options.agentGateway.listAgents() });
  });

  app.post('/api/v1/user-control/agents/rebind', async (request, reply) => {
    const parsed = AgentRebindCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    if (options.userControl.getAgentConnection(parsed.data.agentRegistrationId) === null) {
      return sendError(reply, 404, 'AGENT_REGISTRATION_UNKNOWN');
    }
    await options.agentGateway.rebindAgent(parsed.data.agentRegistrationId);
    options.activityLog.record(
      'AGENT_REBOUND',
      'agent_registration',
      parsed.data.agentRegistrationId,
      'binding revoked by user',
    );
    return AgentsCommandResponseSchema.parse({ agents: options.agentGateway.listAgents() });
  });

  // Encrypted same-machine backup and atomic restore (F0-10). Restore swaps
  // the live stack underneath these handlers via the options object.
  app.post('/api/v1/backup/create', async (request, reply) => {
    const parsed = BackupCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    }
    try {
      const result = await options.backupRestore.create(parsed.data);
      return BackupCreateResponseSchema.parse(result);
    } catch (error) {
      const mapped = backupErrorResponse(reply, error);
      if (mapped !== undefined) {
        return mapped;
      }
      throw error;
    }
  });

  app.post('/api/v1/backup/restore', async (request, reply) => {
    const parsed = BackupRestoreCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    }
    try {
      const result = await options.backupRestore.restore(parsed.data);
      return BackupRestoreResponseSchema.parse(result);
    } catch (error) {
      const mapped = backupErrorResponse(reply, error);
      if (mapped !== undefined) {
        return mapped;
      }
      throw error;
    }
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
