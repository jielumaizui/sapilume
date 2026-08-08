import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { z } from 'zod';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  BootstrapHandshakeRequestSchema,
  BootstrapHandshakeResponseSchema,
  CONNECTOR_CONTRACT_VERSION,
  ConnectorCognitionCommandRequestSchema,
  ConnectorCognitionCommandResponseSchema,
  ConnectorCognitionCommandStatusRequestSchema,
  ConnectorCognitionCommandStatusResponseSchema,
  ConnectorStatusResponseSchema,
  ExchangeHandshakeRequestSchema,
  ExchangeHandshakeResponseSchema,
  ExchangePreflightRequestSchema,
  ExchangePreflightResponseSchema,
  ConnectorAcceptanceSchema,
  ConnectorEventEnvelopeSchema,
  ContextDeliveryRequestSchema,
  ContextDeliveryResponseSchema,
  ContextReplayRequestSchema,
  SessionEndedRequestSchema,
  SessionEndedResponseSchema,
  SessionEndWatchRequestSchema,
  SessionEndWatchResponseSchema,
} from '@sapilume/contracts/connector-contract';
import {
  AgentsCommandResponseSchema,
  BackupCreateCommandSchema,
  BackupCreateResponseSchema,
  BackupRestoreCommandSchema,
  BackupRestoreReceiptCommandSchema,
  BackupRestoreReceiptResponseSchema,
  BackupRestoreResponseSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterOpenTicketResponseSchema,
  ControlCenterSessionSchema,
  WEB_SESSION_HEADER,
  type BackupCreateResponse,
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
import type { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import type { CognitionWorkshopReadModel } from '../../support/read-models/cognition-workshop-read-model.js';
import type { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { ReadModelMaintenance } from '../../support/read-models/read-model-maintenance.js';
import type { ContextPort } from '../../modules/context/context-contract.js';
import { RequestQuiescenceGate } from '../../support/request-quiescence.js';
import {
  SessionEndWatchCapacityExceeded,
  SessionEndWatcherClosed,
  type SessionEndWatcher,
} from '../../support/session-end-watcher.js';
import {
  AgentBindingInvalid,
  AgentConnectionDisabled,
  LocalAgentGatewayNotSynced,
  type LocalAgentGateway,
} from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import type { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  DataUseGrantUnknown,
  SourceDeletionOperationUnknown,
  SourceDeletionRetryUnavailable,
  SourceDeletionTargetStale,
  SourceDeletionTargetUnknown,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  AgentRuntimeRunUnknown,
  type AgentRuntime,
} from '../../modules/agent-runtime/agent-runtime.js';
import { config } from '../../config.js';
import {
  FILE_MAX_SIZE_MIB_MAX,
  ConfigurationRevisionConflict,
} from '../../modules/source-evidence/source-evidence-contract.js';
import {
  ConfigurationValueInvalid,
  SourceFileImportConflict,
  SourceFileImportDeleted,
  type SourceEvidence,
} from '../../modules/source-evidence/source-evidence.js';
import {
  ConfigurationKeyUnknown,
  type ConfigurationCatalog,
} from '../../application/configuration-catalog.js';
import {
  CognitionCommandInvalid,
} from '../../modules/cognition/cognition-contract.js';
import type { Cognition } from '../../modules/cognition/cognition.js';
import type { ApplicationCommandRouter } from '../../application/application-command-router.js';
import type { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import {
  SourceFileImportInvalid,
  SourceFileTooLarge,
  type SourceIngestion,
} from '../../application/source-ingestion.js';
import {
  ModelCredentialMissing,
  ModelCredentialUnknown,
  ModelContextCapabilityInsufficient,
  ModelProfileGenerationConflict,
  ModelProfileStateInvalid,
  ModelProfileVerificationStale,
  type ModelProfileService,
} from '../../application/model-profiles.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
} from '../../modules/cognition/cognition-model-port.js';
import {
  ModelProfileEndpointInvalid,
  ModelProfileUnknown,
} from '../../modules/user-control/user-control.js';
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
import {
  ConfigurationCatalogResponseSchema,
  ConfigurationChangesCommandSchema,
  ConfigurationHistoryResponseSchema,
  ConfigurationResetCommandSchema,
  BrowserCognitionCommandRequestSchema,
  BrowserCognitionCommandResponseSchema,
  AgentRunsResponseSchema,
  AgentRunStopCommandSchema,
  AgentRunStopResponseSchema,
  LlmModelProfileActivateCommandSchema,
  LlmModelProfilePutCommandSchema,
  LlmModelProfileResponseSchema,
  LlmModelProfileSmokeCommandSchema,
  DisplayCacheVersionResponseSchema,
  SourceDeleteCommandSchema,
  SourceDeleteOperationResponseSchema,
  SourceDeletePreviewResponseSchema,
  SourceDeleteRetryCommandSchema,
  SourceDeleteResponseSchema,
  SourceFileImportResponseSchema,
  SourceDetailResponseSchema,
  SourceLibraryResponseSchema,
  SourceLibraryChangesResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
  WorkshopChangesResponseSchema,
  CognitionDetailResponseSchema,
  ContextPackExplanationResponseSchema,
  CognitionListResponseSchema,
  HiveChangesResponseSchema,
  HiveTileResponseSchema,
  F1DiagnosticsResponseSchema,
  DataUseGrantCommandSchema,
  DataUseRevokeCommandSchema,
  DataUsesCommandResponseSchema,
  type DataUseGrantView,
  type DataUseOverview,
} from './control-center-contract.js';

/** Browser views never carry the single local user id. */
function dataUseOverviews(dataLifecycle: DataLifecycle): DataUseOverview[] {
  return dataLifecycle.listUseOverviews().map((overview) => ({
    useKind: overview.useKind,
    generation: overview.generation,
    grants: overview.grants.map((grant): DataUseGrantView => {
      const { userId: _userId, ...view } = grant;
      return view;
    }),
  }));
}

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
  runtimeId: string;
  sessions: WebSessions;
  userControl: UserControl;
  dataLifecycle: DataLifecycle;
  agentRuntime: AgentRuntime;
  agentGateway: LocalAgentGateway;
  uiDir: string;
  canonicalHostname: string;
  sessionBootstrap: WebSessionBootstrap;
  connectorBootstrapCredential: string;
  needsAttention: NeedsAttention;
  activityLog: ActivityLog;
  diagnosticsReadModel: DiagnosticsReadModel;
  backupRestore: BackupRestoreRoutes;
  sourceIngestion: SourceIngestion;
  sourceDeletionCommands: SourceDeletionCommandCoordinator;
  sourceEvidence: SourceEvidence;
  cognition: Cognition;
  context: Pick<ContextPort, 'explain' | 'latestPackForCognition'>;
  sourceLibraryReadModel: SourceLibraryReadModel;
  cognitionWorkshopReadModel: CognitionWorkshopReadModel;
  cognitionHiveReadModel: CognitionHiveReadModel;
  readModelStore: ReadModelStore;
  readModelMaintenance: ReadModelMaintenance;
  configurationCatalog: ConfigurationCatalog;
  modelProfiles: ModelProfileService;
  /** The unified explicit cognition command entry (F1-05). */
  commandRouter: ApplicationCommandRouter;
  sessionEndWatcher: Pick<SessionEndWatcher, 'register' | 'cancel'>;
  transaction<T>(operation: () => T): T;
  requestGate?: RequestQuiescenceGate | undefined;
}

/**
 * The backup/restore use cases the composition root wires in. Restore swaps
 * the stack these handlers read, so the options object is mutated in place
 * by the composition root after a successful switch.
 */
export interface BackupRestoreRoutes {
  create(input: { destinationPath?: string | undefined }): Promise<BackupCreateResponse>;
  restore(input: {
    path: string;
    confirmReintroduceOldData?: boolean | undefined;
  }, runExclusive: <T>(operation: () => Promise<T>) => Promise<T>): Promise<{
    restored: true;
    backup: BackupRestorePreview;
  }>;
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
    { controller: AbortController; onAborted: () => void }
  >();
  const uiRoot = resolve(options.uiDir);
  const canonicalHost = `${options.canonicalHostname}:${options.port}`.toLowerCase();
  const canonicalOrigin = `http://${canonicalHost}`;
  const canonicalAddress = `${canonicalOrigin}/`;
  const restoreReceiptLifetimeMs = 5 * 60 * 1000;
  const restoreReceipts = new Map<string, { sessionId: string; expiresAtMs: number }>();

  const createRestoreReceipt = (): string => randomBytes(24).toString('base64url');

  const registerRestoreReceipt = (sessionId: string, receipt: string): void => {
    const now = Date.now();
    for (const [storedReceipt, record] of restoreReceipts) {
      if (record.expiresAtMs <= now) restoreReceipts.delete(storedReceipt);
    }
    restoreReceipts.set(receipt, { sessionId, expiresAtMs: now + restoreReceiptLifetimeMs });
  };

  const consumeRestoreReceipt = (sessionId: string, receipt: string): boolean => {
    const record = restoreReceipts.get(receipt);
    if (record === undefined) return false;
    if (record.expiresAtMs <= Date.now()) {
      restoreReceipts.delete(receipt);
      return false;
    }
    if (record.sessionId !== sessionId) return false;
    restoreReceipts.delete(receipt);
    return true;
  };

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
      request.raw.off('aborted', tracked.onAborted);
      requestAbortControllers.delete(request.id);
    }
    requestGate.leave(request.id);
  };

  app.addHook('onRequest', async (request) => {
    const controller = new AbortController();
    const onAborted = (): void => {
      // Abort only cancels a request that is still waiting to enter. Fastify
      // lets an already-running handler finish after the client disconnects;
      // releasing that lease here would let restore close its SQLite handle
      // underneath the still-running handler.
      controller.abort();
    };
    requestAbortControllers.set(request.id, { controller, onAborted });
    request.raw.once('aborted', onAborted);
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
  app.addHook('onSend', async (request, _reply, payload) => {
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

  const sessionPayload = (session: { sessionId: string; csrfToken: string }) =>
    ControlCenterSessionSchema.parse({
      sessionId: session.sessionId,
      csrfToken: session.csrfToken,
      userControl: options.userControl.getState(),
      projects: options.userControl.listProjects(),
      dataUses: dataUseOverviews(options.dataLifecycle),
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
      controlCenterAddress: canonicalAddress,
    });

  const agentsCommandPayload = () =>
    AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
    });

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
      return response;
    } catch (error) {
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/bootstrap/session-ended', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    const parsed = SessionEndedRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      const response = SessionEndedResponseSchema.parse(
        options.agentGateway.handleSessionEnded(parsed.data),
      );
      await options.sessionEndWatcher.cancel(parsed.data);
      return response;
    } catch (error) {
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/bootstrap/session-end-watch', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    const parsed = SessionEndWatchRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      if (!options.agentGateway.isNativeSessionActive(parsed.data)) {
        return SessionEndWatchResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'NO_ACTIVE_SESSION',
        });
      }
      const response = SessionEndWatchResponseSchema.parse(
        await options.sessionEndWatcher.register(parsed.data),
      );
      if (response.outcome === 'ENDED') {
        SessionEndedResponseSchema.parse(
          options.agentGateway.handleSessionEnded({
            agentType: parsed.data.agentType,
            codexInstallationId: parsed.data.codexInstallationId,
            nativeSessionId: parsed.data.nativeSessionId,
            reason: 'codex_host_process_exited',
          }),
        );
      } else if (!options.agentGateway.isNativeSessionActive(parsed.data)) {
        // SessionEnd may have landed while the process probe was in flight.
        // Its earlier cancel saw no watch, so retire the just-added fallback.
        await options.sessionEndWatcher.cancel(parsed.data);
        return SessionEndWatchResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'NO_ACTIVE_SESSION',
        });
      }
      return response;
    } catch (error) {
      if (error instanceof SessionEndWatchCapacityExceeded) {
        return sendError(reply, 429, error.code);
      }
      if (error instanceof SessionEndWatcherClosed || error instanceof LocalAgentGatewayNotSynced) {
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

  app.post('/internal/v1/exchange/context/replay', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ContextReplayRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ContextDeliveryResponseSchema.parse(
        await options.agentGateway.handleContextReplay(parsed.data, token),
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

  // The v11 explicit cognition content routes: Binding credential only.
  // The bootstrap credential and browser session headers both fail closed at
  // the gateway's Binding check.
  app.post('/internal/v1/cognition/command', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ConnectorCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      const binding = options.agentGateway.authenticateCognitionBinding(
        parsed.data.agentType,
        parsed.data.codexInstallationId,
        token,
      );
      if (binding.preference === 'disabled') {
        return ConnectorCognitionCommandResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'AGENT_DISABLED',
          operationId: null,
          commandId: null,
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        });
      }
      const outcome = await options.commandRouter.submitConnectorCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        agentRegistrationId: binding.agentRegistrationId,
        connectorInstallationId: parsed.data.codexInstallationId,
        projectCwdHint: parsed.data.projectHint?.cwd ?? null,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint:
          parsed.data.cognitionId !== null && parsed.data.cognitionId !== undefined
            ? {
                kind: 'COGNITION_ID',
                cognitionId: parsed.data.cognitionId,
                requestedScope: parsed.data.requestedScope ?? undefined,
                scopeAgentRegistrationId: parsed.data.scopeAgentRegistrationId ?? undefined,
              }
            : parsed.data.evidenceRefs !== null
              ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: parsed.data.evidenceRefs }
              : parsed.data.exactQuote !== null
                ? { kind: 'EXACT_QUOTE', quote: parsed.data.exactQuote }
                : null,
      });
      return ConnectorCognitionCommandResponseSchema.parse({
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        outcome: outcome.outcome,
        operationId: outcome.operationId,
        commandId: outcome.commandId,
        finalResult: outcome.finalResult,
        cognitionId: outcome.cognitionId,
        detailCode: outcome.detailCode,
        userAction: outcome.userAction,
      });
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof CognitionCommandInvalid) {
        return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/cognition/status', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ConnectorCognitionCommandStatusRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      const binding = options.agentGateway.authenticateCognitionBinding(
        parsed.data.agentType,
        parsed.data.codexInstallationId,
        token,
      );
      if (binding.preference === 'disabled') {
        return ConnectorCognitionCommandStatusResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'AGENT_DISABLED',
          operationId: null,
          commandId: null,
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        });
      }
      const status = options.commandRouter.connectorCommandStatus(
        parsed.data.operationId,
        binding.agentRegistrationId,
      );
      return ConnectorCognitionCommandStatusResponseSchema.parse({
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        outcome: status === null ? 'OPERATION_UNKNOWN' : status.outcome,
        operationId: status?.operationId ?? null,
        commandId: status?.commandId ?? null,
        finalResult: status?.finalResult ?? null,
        cognitionId: status?.cognitionId ?? null,
        detailCode: status?.detailCode ?? null,
        userAction: status?.userAction ?? null,
      });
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

  // The browser explicit command entry (F1-05): the same unified submit as
  // the MCP tools; session + CSRF + Origin are enforced by the write guard.
  app.post('/api/v1/cognition-commands', async (request, reply) => {
    const parsed = BrowserCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      const outcome = await options.commandRouter.submitBrowserCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        projectId: parsed.data.projectId,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint:
          parsed.data.cognitionId !== null && parsed.data.cognitionId !== undefined
            ? {
                kind: 'COGNITION_ID',
                cognitionId: parsed.data.cognitionId,
                requestedScope: parsed.data.requestedScope ?? undefined,
                scopeAgentRegistrationId: parsed.data.scopeAgentRegistrationId ?? undefined,
                scopeAuthorizationBasis:
                  parsed.data.scopeConfirmation === true ? 'BROWSER_SCOPE_DIALOG' : undefined,
              }
            : parsed.data.evidenceRefs !== null
              ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: parsed.data.evidenceRefs }
              : parsed.data.exactQuote !== null
                ? { kind: 'EXACT_QUOTE', quote: parsed.data.exactQuote }
                : null,
      });
      return BrowserCognitionCommandResponseSchema.parse(outcome);
    } catch (error) {
      if (error instanceof CognitionCommandInvalid) {
        return sendError(reply, 400, error.code);
      }
      throw error;
    }
  });

  // A PROCESSING browser receipt remains observable through the same local
  // session and Project boundary.  It deliberately cannot inspect MCP work
  // or an operation from another Project just by knowing an opaque id.
  app.get('/api/v1/cognition-commands/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'COGNITION_STATUS_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const status = options.commandRouter.browserCommandStatus(
      params.data.operationId,
      query.data.projectId,
    );
    if (status === null) return sendError(reply, 404, 'COGNITION_STATUS_NOT_FOUND');
    return BrowserCognitionCommandResponseSchema.parse(status);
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
    return ControlCenterSessionBootstrapSchema.parse({
      ...sessionPayload(issued),
      sessionToken: `${issued.sessionId}.${issued.secret}`,
    });
  });

  app.get('/api/v1/session', async (request, reply) => {
    const token = webSessionToken(request);
    const existing = options.sessions.verify(token);
    if (!existing) {
      return sendError(
        reply,
        401,
        token ? 'WEB_SESSION_INVALID' : 'WEB_SESSION_BOOTSTRAP_REQUIRED',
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
      options.transaction(() => {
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
      });
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof UserControlStateCorrupt) {
        return sendError(reply, 500, error.code);
      }
      throw error;
    }
    return agentsCommandPayload();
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
    return agentsCommandPayload();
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
    return agentsCommandPayload();
  });

  app.post('/api/v1/user-control/agents/project-mappings/remove', async (request, reply) => {
    const parsed = AgentProjectMappingRemoveCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    options.userControl.removeAgentProjectMapping(parsed.data.mappingId);
    return agentsCommandPayload();
  });

  // Scoped data use grant/revoke (F1-02). Every change bumps the use-kind
  // epoch; the response re-reads the authoritative overviews. F1-04 (S-4):
  // a model-processing grant only exists with its exact provider/location/
  // profile generation, validated against the current profile truth.
  app.post('/api/v1/data-use-grants', async (request, reply) => {
    const parsed = DataUseGrantCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'DATA_USE_COMMAND_INVALID');
    }
    try {
      options.transaction(() => {
        if (
          parsed.data.projectId !== null &&
          !options.userControl.listProjects().some((project) => project.projectId === parsed.data.projectId)
        ) {
          throw new ProjectUnknown(parsed.data.projectId);
        }
        if (
          parsed.data.agentRegistrationId !== null &&
          options.userControl.getAgentConnection(parsed.data.agentRegistrationId) === null
        ) {
          throw new AgentRegistrationUnknown(parsed.data.agentRegistrationId);
        }
        if (parsed.data.useKind === 'COGNITION_MODEL_PROCESSING') {
          const provider = options.userControl
            .listCognitionModelProfiles()
            .find((profile) => profile.profileId === parsed.data.providerId);
          if (provider === undefined) {
            throw new ModelProfileUnknown(parsed.data.providerId ?? '');
          }
          if (
            provider.processingLocation !== parsed.data.processingLocation ||
            provider.generation !== parsed.data.profileGeneration
          ) {
            throw new ModelProfileGenerationConflict(provider.profileId);
          }
        }
        const created = options.dataLifecycle.grantScopedUse({
          useKind: parsed.data.useKind,
          userId: options.userControl.getState().userId,
          projectId: parsed.data.projectId,
          agentRegistrationId: parsed.data.agentRegistrationId,
          processingLocation: parsed.data.processingLocation,
          providerId: parsed.data.providerId,
          profileGeneration: parsed.data.profileGeneration,
        });
        options.activityLog.record(
          'DATA_USE_GRANTED',
          'data_use_grant',
          created.permissionId,
          `${created.useKind} granted (generation ${created.generation})`,
        );
      });
    } catch (error) {
      if (error instanceof ProjectUnknown || error instanceof AgentRegistrationUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileGenerationConflict) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
    return DataUsesCommandResponseSchema.parse({
      dataUses: dataUseOverviews(options.dataLifecycle),
    });
  });

  app.post('/api/v1/data-use-grants/revoke', async (request, reply) => {
    const parsed = DataUseRevokeCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'DATA_USE_COMMAND_INVALID');
    }
    try {
      options.transaction(() => {
        const revoked = options.dataLifecycle.revokeGrant(parsed.data.permissionId);
        options.activityLog.record(
          'DATA_USE_REVOKED',
          'data_use_grant',
          revoked.permissionId,
          `${revoked.useKind} revoked (generation ${revoked.generation})`,
        );
      });
    } catch (error) {
      if (error instanceof DataUseGrantUnknown) {
        return sendError(reply, 404, error.code);
      }
      throw error;
    }
    return DataUsesCommandResponseSchema.parse({
      dataUses: dataUseOverviews(options.dataLifecycle),
    });
  });

  // RunStop is separate from permission/revocation. Codex currently exposes
  // only an honest RUN_BOUNDARY capability, but this route always calls the
  // AgentRuntime owner and records that real result on the run.
  app.get('/api/v1/agent-runs', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_RUN_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    return AgentRunsResponseSchema.parse({
      projectId: parsed.data.projectId,
      runs: options.agentRuntime.listRunsForProject(parsed.data.projectId, 50).map((run) => ({
        runId: run.runId,
        agentRegistrationId: run.agentRegistrationId,
        state: run.state,
        runStopResult:
          run.runStopResult === 'UNSUPPORTED_BY_CONNECTOR'
            ? 'UNSUPPORTED_BY_CONNECTOR'
            : null,
      })),
    });
  });

  app.post('/api/v1/agent-runs/:runId/stop', async (request, reply) => {
    const params = z.object({ runId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = AgentRunStopCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'AGENT_RUN_STOP_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    try {
      const result = options.agentRuntime.requestRunStopForProject(
        params.data.runId,
        parsed.data.projectId,
      );
      options.activityLog.record(
        'RUN_STOP_REQUESTED',
        'agent_run',
        params.data.runId,
        result.outcome,
      );
      return AgentRunStopResponseSchema.parse({ runId: params.data.runId, ...result });
    } catch (error) {
      if (error instanceof AgentRuntimeRunUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
  });

  /**
   * Manual file import (F1-02): browser session + CSRF (write guard above),
   * whitelisted fields, one bounded file. The Project and the operation-
   * scoped authorization are required; the path is never persisted or logged.
   */
  app.post('/api/v1/sources/files', async (request, reply) => {
    const effectiveBytes = options.configurationCatalog.effectiveFileMaxSizeMiB() * 1024 * 1024;
    let fileBytes: Buffer | null = null;
    let fileName: string | null = null;
    let declaredContentType: string | null = null;
    let fileCount = 0;
    let fileTooLarge = false;
    const fields = new Map<string, string>();
    let fieldsInvalid = false;
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          fileCount += 1;
          fileName = part.filename;
          declaredContentType = part.mimetype;
          const chunks: Buffer[] = [];
          let total = 0;
          let overflow = false;
          // The stream is always fully drained so the parser never stalls;
          // bytes are only accumulated while inside the effective limit.
          for await (const chunk of part.file as AsyncIterable<Buffer>) {
            total += chunk.length;
            if (total > effectiveBytes) {
              overflow = true;
            } else if (!overflow) {
              chunks.push(chunk);
            }
          }
          if (overflow || part.file.truncated) {
            fileTooLarge = true;
          } else if (fileCount === 1) {
            fileBytes = Buffer.concat(chunks);
          }
        } else if (part.type === 'field') {
          if (
            (part.fieldname !== 'projectId' &&
              part.fieldname !== 'importRequestId' &&
              part.fieldname !== 'mode') ||
            typeof part.value !== 'string' ||
            fields.has(part.fieldname)
          ) {
            fieldsInvalid = true;
          } else {
            fields.set(part.fieldname, part.value);
          }
        }
      }
    } catch (error) {
      // The plugin's hard-limit throw carries the same "over the limit"
      // semantics as the application overflow branch: it is never the
      // generic invalid-command 400.
      if (error instanceof app.multipartErrors.RequestFileTooLargeError) {
        return sendError(reply, 413, 'FILE_TOO_LARGE');
      }
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    if (request.raw.aborted) {
      // An aborted upload can end a file part mid-way without any stream
      // error; a partial file is never committed.
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    if (fileTooLarge) {
      return sendError(reply, 413, 'FILE_TOO_LARGE');
    }
    if (fieldsInvalid || fileCount !== 1 || fileBytes === null) {
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    const projectId = fields.get('projectId');
    const importRequestId = fields.get('importRequestId');
    const mode = fields.get('mode');
    if (
      projectId === undefined ||
      importRequestId === undefined ||
      (mode !== 'IMPORT_ONLY' && mode !== 'IMPORT_AND_DISTILL')
    ) {
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    if (!options.userControl.listProjects().some((project) => project.projectId === projectId)) {
      return sendError(reply, 404, 'PROJECT_UNKNOWN');
    }
    try {
      const result = options.sourceIngestion.importManualFile({
        importRequestId,
        projectId,
        userId: options.userControl.getState().userId,
        mode,
        fileName: fileName ?? '',
        declaredContentType: declaredContentType ?? '',
        bytes: fileBytes,
        maxSizeBytes: effectiveBytes,
      });
      options.activityLog.record(
        'SOURCE_FILE_IMPORTED',
        'source',
        result.sourceId,
        `${result.canonicalByteLength} bytes imported (${result.transformCode})`,
      );
      return SourceFileImportResponseSchema.parse({
        ...result,
        dataUses: dataUseOverviews(options.dataLifecycle),
      });
    } catch (error) {
      if (error instanceof SourceFileTooLarge) {
        return sendError(reply, 413, error.code);
      }
      if (error instanceof SourceFileImportInvalid) {
        return sendError(reply, 400, error.code);
      }
      if (error instanceof SourceFileImportConflict) {
        return sendError(reply, 409, error.code);
      }
      if (error instanceof SourceFileImportDeleted) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  // Typed ConfigurationCatalog (F1-02). Every key routes to its owner typed
  // command with an expected-revision CAS; there is no generic setter.
  // Like every browser read surface, these routes require a valid Web session.
  const requireWebSession = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (options.sessions.verify(webSessionToken(request)) === null) {
      sendError(reply, 401, 'WEB_SESSION_INVALID');
      return false;
    }
    return true;
  };

  const requireProject = (projectId: string, reply: FastifyReply): boolean => {
    if (!options.userControl.listProjects().some((project) => project.projectId === projectId)) {
      sendError(reply, 404, 'PROJECT_UNKNOWN');
      return false;
    }
    return true;
  };

  const encodeCursor = (value: Record<string, string | number>): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const decodeCursor = <T extends z.ZodType>(
    cursor: string | undefined,
    schema: T,
  ): z.output<T> | null => {
    if (cursor === undefined) return null;
    try {
      const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
      const parsed = schema.safeParse(value);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };
  const sourceCursorSchema = z.object({ receivedAtMs: z.number().int().nonnegative(), sourceId: z.string().min(1) }).strict();
  const workshopCursorSchema = z.object({ createdAtMs: z.number().int().nonnegative(), operationId: z.string().min(1) }).strict();

  // Cache payloads are never authorization truth. The browser must obtain
  // this conservative DataLifecycle-owned stamp before it renders IndexedDB.
  app.get('/api/v1/display-cache-version', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'DISPLAY_CACHE_VERSION_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    return DisplayCacheVersionResponseSchema.parse({
      projectId: parsed.data.projectId,
      ...options.dataLifecycle.displayCacheVersion(),
    });
  });

  // F1-09 Source Library: a bounded catch-up advances only rebuildable
  // projection receipts; actual source bodies are read again through owner.
  app.get('/api/v1/sources', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(120).default(80),
      sourceKind: z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']).optional(),
      coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']).optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const cursor = decodeCursor(parsed.data.cursor, sourceCursorSchema);
    if (parsed.data.cursor !== undefined && cursor === null) return sendError(reply, 400, 'SOURCE_CURSOR_INVALID');
    const sourceQuery = {
      projectId: parsed.data.projectId,
      limit: parsed.data.limit + 1,
      cursor,
      sourceKind: parsed.data.sourceKind ?? null,
      coverageState: parsed.data.coverageState ?? null,
    };
    let projectedRows = options.sourceLibraryReadModel.list(sourceQuery);
    // A cold cache may need one bounded catch-up to expose the first data.
    // Once it has rows, advancing an arbitrary historical backlog belongs to
    // the MAINTENANCE lane, never the user's page request.
    const hasSourceProjection = options.sourceLibraryReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      sourceKind: null,
      coverageState: null,
    }).length > 0;
    if (projectedRows.length === 0 && !hasSourceProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      projectedRows = options.sourceLibraryReadModel.list(sourceQuery);
    }
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return SourceLibraryResponseSchema.parse({
      projectId: parsed.data.projectId,
      rows,
      nextCursor: projectedRows.length > parsed.data.limit && last !== undefined
        ? encodeCursor({ receivedAtMs: last.receivedAtMs, sourceId: last.sourceId })
        : null,
      readModel: options.readModelStore.status('sources'),
    });
  });

  app.get('/api/v1/sources/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_CHANGE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const changes = options.readModelStore.receiptChanges(
      'sources',
      parsed.data.projectId,
      parsed.data.watermark,
    );
    return SourceLibraryChangesResponseSchema.parse({
      projectId: parsed.data.projectId,
      watermark: changes.watermark,
      changes: changes.changes.map((change) => {
        const row = options.sourceLibraryReadModel.row(change.entityId, parsed.data.projectId);
        return { kind: row === null ? 'delete' : 'upsert', sourceId: change.entityId, row };
      }),
      readModel: options.readModelStore.status('sources'),
    });
  });

  // A delete barrier can make the owner detail 404 immediately. This status
  // route intentionally does not re-open SourceEvidence; it is a content-free
  // Project-owned lifecycle receipt that remains usable through physical erase.
  app.get('/api/v1/sources/:sourceId/delete-status', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_DELETE_STATUS_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const view = options.dataLifecycle.latestSourceDeletionOperationView(
      params.data.sourceId,
      query.data.projectId,
    );
    if (view === null || view.projectId === null) {
      return sendError(reply, 404, 'SOURCE_DELETE_STATUS_NOT_FOUND');
    }
    return SourceDeleteOperationResponseSchema.parse(view);
  });

  app.get('/api/v1/sources/:sourceId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({
      projectId: z.string().min(1),
      evidenceSpanId: z.string().min(1).optional(),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const detail = options.sourceEvidence.inspectSource(
      params.data.sourceId,
      query.data.projectId,
      query.data.evidenceSpanId,
    );
    if (detail === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    return SourceDetailResponseSchema.parse({
      sourceId: detail.source.sourceId,
      sourceKind: detail.source.sourceKind,
      projectId: query.data.projectId,
      latestRevision: {
        sourceRevisionId: detail.latestRevision.sourceRevisionId,
        revisionSeq: detail.latestRevision.revisionSeq,
        revisionKind: detail.latestRevision.revisionKind,
        receivedAtMs: detail.latestRevision.receivedAtMs,
      },
      spans: detail.spans.map((span) => ({
        evidenceSpanId: span.evidenceSpanId,
        sourceRevisionId: span.sourceRevisionId,
        role: span.role,
        startUtf8Byte: span.startUtf8Byte,
        endUtf8Byte: span.endUtf8Byte,
        quoteSha256: span.quoteSha256,
        lineStart: span.lineStart,
        lineEnd: span.lineEnd,
        quote: span.quote,
      })),
      focusedSpan: detail.focusedSpan === null ? null : {
        evidenceSpanId: detail.focusedSpan.evidenceSpanId,
        sourceRevisionId: detail.focusedSpan.sourceRevisionId,
        role: detail.focusedSpan.role,
        startUtf8Byte: detail.focusedSpan.startUtf8Byte,
        endUtf8Byte: detail.focusedSpan.endUtf8Byte,
        quoteSha256: detail.focusedSpan.quoteSha256,
        lineStart: detail.focusedSpan.lineStart,
        lineEnd: detail.focusedSpan.lineEnd,
        quote: detail.focusedSpan.quote,
      },
    });
  });

  // F1-10 delete preview is a narrow metadata query. It does not read a
  // Source body, and it uses the same BASIS/SUPPORT rule as Cognition's
  // propagation participant so confirmation cannot promise a different fate.
  app.get('/api/v1/sources/:sourceId/delete-preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const target = options.sourceEvidence.findSourceDeletionTargetInProject(
      params.data.sourceId,
      query.data.projectId,
    );
    if (target === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    const impact = options.cognition.sourceDeletionImpact(target.sourceId);
    return SourceDeletePreviewResponseSchema.parse({
      sourceId: target.sourceId,
      projectId: query.data.projectId,
      sourceGeneration: target.sourceGeneration,
      ...impact,
      contextStopsImmediately: true,
      physicalCleanup: 'BACKGROUND',
    });
  });

  app.delete('/api/v1/sources/:sourceId', async (request, reply) => {
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = SourceDeleteCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_COMMAND_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const target = options.sourceEvidence.findSourceDeletionTargetInProject(
      params.data.sourceId,
      parsed.data.projectId,
    );
    if (target === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    try {
      const deletion = options.sourceDeletionCommands.request({
        sourceId: target.sourceId,
        expectedSourceGeneration: parsed.data.expectedSourceGeneration,
      });
      return SourceDeleteResponseSchema.parse({
        sourceId: target.sourceId,
        operationId: deletion.operationId,
        deletionGeneration: deletion.deletionGeneration,
        sourceGeneration: deletion.sourceGeneration,
        status: deletion.status,
        completed: deletion.completed,
        warningCode: deletion.warningCode,
      });
    } catch (error) {
      if (error instanceof SourceDeletionTargetUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof SourceDeletionTargetStale) {
        return sendError(reply, 409, error.code, {
          expectedSourceGeneration: error.expectedSourceGeneration,
          actualSourceGeneration: error.actualSourceGeneration,
        });
      }
      throw error;
    }
  });

  app.post('/api/v1/source-deletions/:operationId/retry', async (request, reply) => {
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = SourceDeleteRetryCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_RETRY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    try {
      const view = options.dataLifecycle.retryFailedSourceDeletion({
        operationId: params.data.operationId,
        projectId: parsed.data.projectId,
        expectedDeletionGeneration: parsed.data.expectedDeletionGeneration,
      });
      if (view.projectId === null) throw new SourceDeletionOperationUnknown(params.data.operationId);
      return SourceDeleteOperationResponseSchema.parse(view);
    } catch (error) {
      if (error instanceof SourceDeletionOperationUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof SourceDeletionRetryUnavailable) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  app.get('/api/v1/cognition-operations', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(80),
      states: z.string().optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const cursor = decodeCursor(parsed.data.cursor, workshopCursorSchema);
    if (parsed.data.cursor !== undefined && cursor === null) return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    const states = parsed.data.states?.split(',').filter((state) => state.length > 0) ?? [];
    if (states.length > 8) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const workshopQuery = {
      projectId: parsed.data.projectId,
      limit: parsed.data.limit + 1,
      cursor,
      states,
    };
    let projectedRows = options.cognitionWorkshopReadModel.list(workshopQuery);
    const hasWorkshopProjection = options.cognitionWorkshopReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      states: [],
    }).length > 0;
    if (projectedRows.length === 0 && !hasWorkshopProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      projectedRows = options.cognitionWorkshopReadModel.list(workshopQuery);
    }
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return WorkshopResponseSchema.parse({
      projectId: parsed.data.projectId,
      rows,
      nextCursor: projectedRows.length > parsed.data.limit && last !== undefined
        ? encodeCursor({ createdAtMs: last.createdAtMs, operationId: last.operationId })
        : null,
      readModel: options.readModelStore.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_CHANGE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const changes = options.readModelStore.receiptChanges(
      'workshop',
      parsed.data.projectId,
      parsed.data.watermark,
    );
    return WorkshopChangesResponseSchema.parse({
      projectId: parsed.data.projectId,
      watermark: changes.watermark,
      changes: changes.changes.map((change) => {
        const row = options.cognitionWorkshopReadModel.row(change.entityId, parsed.data.projectId);
        return { kind: row === null ? 'delete' : 'upsert', operationId: change.entityId, row };
      }),
      readModel: options.readModelStore.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const detail = options.cognition.inspectOperation(params.data.operationId, query.data.projectId);
    if (detail === null) return sendError(reply, 404, 'COGNITION_OPERATION_NOT_FOUND');
    return WorkshopDetailResponseSchema.parse({
      operationId: detail.operation.operationId,
      state: detail.operation.state,
      finalResult: detail.command?.finalResult ?? null,
      detailCode: detail.command?.finalDetailCode ?? detail.operation.failureCode ?? detail.operation.lastErrorCode,
      targetSpans: detail.targetSpans.map((span) => ({
        evidenceSpanId: span.evidenceSpanId,
        sourceId: span.sourceId,
        sourceRevisionId: span.sourceRevisionId,
        startUtf8Byte: span.startUtf8Byte,
        endUtf8Byte: span.endUtf8Byte,
        lineStart: span.lineStart,
        lineEnd: span.lineEnd,
        quoteSha256: span.quoteSha256,
      })),
      interpretationCount: detail.interpretations.length,
      interpretations: detail.interpretations.map((interpretation) => ({
        proposedType: interpretation.proposedType,
        proposedScope: interpretation.proposedScope,
        allowedInfluence: [...interpretation.proposedAllowedInfluence],
        uncertainty: interpretation.uncertainty,
        persistence: interpretation.persistence,
      })),
    });
  });

  app.get('/api/v1/cognitions', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      type: z.string().min(1).optional(),
      scope: z.string().min(1).optional(),
      status: z.literal('active').optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const cognitionQuery = {
      projectId: parsed.data.projectId,
      limit: parsed.data.limit + 1,
      cursor: parsed.data.cursor ?? null,
      cognitionType: parsed.data.type ?? null,
      effectiveScope: parsed.data.scope ?? null,
    };
    let projectedRows = options.cognitionHiveReadModel.list(cognitionQuery);
    const hasCognitionProjection = options.cognitionHiveReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      cognitionType: null,
      effectiveScope: null,
    }).length > 0;
    if (projectedRows.length === 0 && !hasCognitionProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      projectedRows = options.cognitionHiveReadModel.list(cognitionQuery);
    }
    const rows = projectedRows.slice(0, parsed.data.limit);
    return CognitionListResponseSchema.parse({
      projectId: parsed.data.projectId,
      rows,
      nextCursor: projectedRows.length > parsed.data.limit ? rows.at(-1)?.cognitionId ?? null : null,
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/cognitions/:cognitionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ cognitionId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const detail = options.cognition.inspectCurrentCognition(params.data.cognitionId, query.data.projectId);
    if (detail === null) return sendError(reply, 404, 'COGNITION_NOT_FOUND');
    return CognitionDetailResponseSchema.parse({
      cognitionId: detail.revision.cognitionId,
      cognitiveRevisionId: detail.revision.revisionId,
      statement: detail.revision.statement,
      type: detail.revision.type,
      effectiveScope: detail.revision.effectiveScope,
      allowedInfluence: [...detail.revision.allowedInfluence],
      sourceIds: [...detail.revision.sourceIds],
      createdByOperationId: detail.createdByOperationId,
      evidenceRefs: detail.basis,
      contextPackId: options.context.latestPackForCognition({
        projectId: query.data.projectId,
        cognitionId: detail.revision.cognitionId,
      }),
    });
  });

  app.get('/api/v1/context-packs/:packId/explanation', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ packId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({
      projectId: z.string().min(1),
      cognitionId: z.string().min(1).optional(),
      revisionId: z.string().min(1).optional(),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'CONTEXT_EXPLANATION_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const explanation = options.context.explain({
      packId: params.data.packId,
      projectId: query.data.projectId,
      cognitionId: query.data.cognitionId,
      revisionId: query.data.revisionId,
    });
    if (explanation === null) return sendError(reply, 404, 'CONTEXT_EXPLANATION_NOT_FOUND');
    return ContextPackExplanationResponseSchema.parse({
      packId: explanation.packId,
      packIdentity: explanation.packIdentity,
      runId: explanation.runId,
      nativeTurnId: explanation.nativeTurnId,
      projectId: explanation.projectId,
      evaluatedAtMs: explanation.evaluatedAtMs,
      status: explanation.status,
      truncated: explanation.truncated,
      decisions: explanation.decisions.map((decision) => ({
        cognitionId: decision.cognitionId,
        cognitiveRevisionId: decision.revisionId,
        outcome: decision.outcome,
        reasonCodes: decision.reasonCodes,
        item: decision.item === null ? null : {
          cognitionId: decision.item.cognitionId,
          cognitiveRevisionId: decision.item.revisionId,
          statement: decision.item.statement,
          type: decision.item.type,
          effectiveScope: decision.item.effectiveScope,
          allowedInfluence: [...decision.item.allowedInfluence],
        },
      })),
    });
  });

  app.get('/api/v1/cognition-hive/tiles', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      minTileQ: z.coerce.number().int().default(-1),
      maxTileQ: z.coerce.number().int().default(1),
      minTileR: z.coerce.number().int().default(-1),
      maxTileR: z.coerce.number().int().default(1),
      limit: z.coerce.number().int().min(1).max(1200).default(600),
    }).strict().superRefine((query, context) => {
      if (query.minTileQ > query.maxTileQ || query.minTileR > query.maxTileR) {
        context.addIssue({ code: 'custom', message: 'tile bounds are inverted' });
      }
    }).safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_TILE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    let tile = options.cognitionHiveReadModel.tile(parsed.data);
    const hasHiveProjection = options.cognitionHiveReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      cognitionType: null,
      effectiveScope: null,
    }).length > 0;
    if (tile.cells.length === 0 && !hasHiveProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      tile = options.cognitionHiveReadModel.tile(parsed.data);
    }
    return HiveTileResponseSchema.parse({
      projectId: parsed.data.projectId,
      ...tile,
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/cognition-hive/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_CHANGE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const changes = options.cognitionHiveReadModel.changes(parsed.data.projectId, parsed.data.watermark);
    return HiveChangesResponseSchema.parse({
      projectId: parsed.data.projectId,
      ...changes,
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/diagnostics/f1', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return F1DiagnosticsResponseSchema.parse(options.diagnosticsReadModel.f1Summary());
  });

  app.get('/api/v1/configuration/catalog', async (request, reply) => {
    if (!requireWebSession(request, reply)) {
      return;
    }
    return ConfigurationCatalogResponseSchema.parse({
      entries: options.configurationCatalog.describe(),
    });
  });

  app.get('/api/v1/configuration/effective', async (request, reply) => {
    if (!requireWebSession(request, reply)) {
      return;
    }
    return ConfigurationCatalogResponseSchema.parse({
      entries: options.configurationCatalog.describe(),
    });
  });

  app.get('/api/v1/configuration/history', async (request, reply) => {
    if (!requireWebSession(request, reply)) {
      return;
    }
    const parsed = z.object({ key: z.string().min(1) }).strict().safeParse(request.query);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONFIGURATION_KEY_UNKNOWN');
    }
    try {
      return ConfigurationHistoryResponseSchema.parse({
        revisions: options.configurationCatalog.history(parsed.data.key),
      });
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) {
        return sendError(reply, 404, error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/configuration/changes', async (request, reply) => {
    const parsed = ConfigurationChangesCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONFIGURATION_COMMAND_INVALID');
    }
    try {
      const entries = options.configurationCatalog.change({ changes: parsed.data.changes });
      options.activityLog.record(
        'CONFIGURATION_CHANGED',
        'configuration',
        parsed.data.changes.map((change) => change.key).join(','),
        `${parsed.data.changes.length} key(s) saved`,
      );
      return ConfigurationCatalogResponseSchema.parse({ entries });
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ConfigurationValueInvalid) {
        return sendError(reply, 400, error.code);
      }
      if (error instanceof ConfigurationRevisionConflict) {
        return sendError(reply, 409, error.code, { key: error.key });
      }
      throw error;
    }
  });

  app.post('/api/v1/configuration/reset', async (request, reply) => {
    const parsed = ConfigurationResetCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONFIGURATION_COMMAND_INVALID');
    }
    try {
      const entries = options.configurationCatalog.reset(parsed.data);
      options.activityLog.record(
        'CONFIGURATION_RESET',
        'configuration',
        parsed.data.key,
        'restored default',
      );
      return ConfigurationCatalogResponseSchema.parse({ entries });
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ConfigurationRevisionConflict) {
        return sendError(reply, 409, error.code, { key: error.key });
      }
      throw error;
    }
  });

  // LLM candidate profile (F1-02). The secret is write-only: it enters the
  // SecureCredentialStore and never appears in any response.
  app.get('/api/v1/model-profiles/llm', async (request, reply) => {
    if (!requireWebSession(request, reply)) {
      return;
    }
    return LlmModelProfileResponseSchema.parse({
      profile: options.modelProfiles.currentLlmProfile(),
    });
  });

  app.put('/api/v1/model-profiles/llm', async (request, reply) => {
    const parsed = LlmModelProfilePutCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    }
    try {
      const profile = await options.modelProfiles.saveLlmProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_SAVED',
        'model_profile',
        profile.profileId,
        `LLM candidate saved (${profile.processingLocation}, generation ${profile.generation})`,
      );
      return LlmModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileEndpointInvalid) {
        return sendError(reply, 400, error.code);
      }
      if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
        return sendError(reply, 404, error.code);
      }
      throw error;
    }
  });

  // Synthetic structured-output smoke (F1-04): only built-in synthetic text
  // ever leaves the process. Success writes the verification receipt; the
  // profile state and error code are answered honestly in place. Smoke never
  // activates and never grants.
  app.post('/api/v1/model-profiles/llm/smoke', async (request, reply) => {
    const parsed = LlmModelProfileSmokeCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    }
    try {
      const profile = await options.modelProfiles.smokeLlmProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_VERIFIED',
        'model_profile',
        profile.profileId,
        `LLM smoke passed (${profile.processingLocation}, generation ${profile.generation})`,
      );
      return LlmModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileGenerationConflict) {
        return sendError(reply, 409, error.code);
      }
      if (error instanceof ModelProfileStateInvalid || error instanceof ModelCredentialMissing) {
        return sendError(reply, 409, error.code);
      }
      if (
        error instanceof CognitionModelTransientFailure ||
        error instanceof CognitionModelPermanentFailure
      ) {
        options.activityLog.record(
          'MODEL_PROFILE_SMOKE_FAILED',
          'model_profile',
          parsed.data.profileId,
          `LLM smoke failed (${error.code})`,
        );
        return sendError(reply, 502, error.code);
      }
      if (error instanceof CognitionModelCallAborted) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  // Activation (F1-04): generation CAS + same-generation receipt + AUTO
  // capability floor. A failed activation keeps the old active; activation
  // never creates a DataUse grant.
  app.post('/api/v1/model-profiles/llm/activate', async (request, reply) => {
    const parsed = LlmModelProfileActivateCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    }
    try {
      const profile = await options.modelProfiles.activateLlmProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_ACTIVATED',
        'model_profile',
        profile.profileId,
        `LLM profile activated (${profile.processingLocation}, generation ${profile.generation})`,
      );
      return LlmModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (
        error instanceof ModelProfileGenerationConflict ||
        error instanceof ModelProfileVerificationStale ||
        error instanceof ModelContextCapabilityInsufficient
      ) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/needs-attention/dismiss', async (request, reply) => {
    const parsed = z.object({ issueId: z.string().min(1) }).strict().safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'NEEDS_ATTENTION_COMMAND_INVALID');
    }
    const dismissed = options.transaction(() => {
      if (!options.needsAttention.dismiss(parsed.data.issueId)) {
        return false;
      }
      options.activityLog.record(
        'NEEDS_ATTENTION_DISMISSED',
        'issue',
        parsed.data.issueId,
        'dismissed',
      );
      return true;
    });
    if (!dismissed) {
      return sendError(reply, 404, 'NEEDS_ATTENTION_NOT_FOUND');
    }
    return { ok: true };
  });

  // Re-probe is read-only: it re-runs the catalog sync without touching any
  // persisted preference.
  app.post('/api/v1/agents/reprobe', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    await options.agentGateway.syncCatalog({
      initialDeploymentSync: false,
      onCommit: () => {
        options.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex');
        options.activityLog.record('AGENT_REPROBED', 'connector', 'codex', 'catalog re-synced');
      },
    });
    return agentsCommandPayload();
  });

  app.post('/api/v1/user-control/agents/rebind', async (request, reply) => {
    const parsed = AgentRebindCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    if (options.userControl.getAgentConnection(parsed.data.agentRegistrationId) === null) {
      return sendError(reply, 404, 'AGENT_REGISTRATION_UNKNOWN');
    }
    await options.agentGateway.rebindAgent(
      parsed.data.agentRegistrationId,
      () => {
        options.activityLog.record(
          'AGENT_REBOUND',
          'agent_registration',
          parsed.data.agentRegistrationId,
          'binding revoked by user',
        );
      },
    );
    return agentsCommandPayload();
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
    const requestingSession = options.sessions.verify(webSessionToken(request));
    if (requestingSession === null) {
      return sendError(reply, 401, 'WEB_SESSION_INVALID');
    }
    try {
      const result = await options.backupRestore.restore(parsed.data, (operation) =>
        requestGate.runExclusive(request.id, operation),
      );
      const receipt = createRestoreReceipt();
      const response = BackupRestoreResponseSchema.parse({
        ...result,
        receipt,
      });
      // Register only after the complete response satisfies the public schema;
      // an internal restore-contract failure must not leave an orphan receipt.
      registerRestoreReceipt(requestingSession.sessionId, receipt);
      return response;
    } catch (error) {
      const mapped = backupErrorResponse(reply, error);
      if (mapped !== undefined) {
        return mapped;
      }
      throw error;
    }
  });

  app.post('/api/v1/backup/restore/receipt', async (request, reply) => {
    const parsed = BackupRestoreReceiptCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'BACKUP_RESTORE_RECEIPT_INVALID');
    }
    const requestingSession = options.sessions.verify(webSessionToken(request));
    if (requestingSession === null) {
      return sendError(reply, 401, 'WEB_SESSION_INVALID');
    }
    return BackupRestoreReceiptResponseSchema.parse({
      verified: consumeRestoreReceipt(requestingSession.sessionId, parsed.data.receipt),
    });
  });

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
