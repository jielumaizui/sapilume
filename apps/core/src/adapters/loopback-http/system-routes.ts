import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  BackupCreateCommandSchema,
  BackupCreateResponseSchema,
  BackupOperationProgressSchema,
  BackupRestoreCommandSchema,
  BackupRestoreResponseSchema,
  ControlCenterOpenTicketResponseSchema,
  ControlCenterSessionBootstrapSchema,
  DiagnosticsRecheckResponseSchema,
  F1DiagnosticsResponseSchema,
  NeedsAttentionPageSchema,
} from './contracts/system.js';
import type { SendError, VerticalRouteContext } from './route-context.js';
import { openTicketUrl } from '../../composition/web-session-bootstrap.js';
import { DiagnosticsCheckFailed } from '../../support/diagnostics-read-model.js';
import {
  BackupArchiveIncompatible,
  BackupArchiveInvalid,
  BackupAuthenticationFailed,
  BackupKeyInvalid,
  BackupKeyMissing,
  BackupResourceLimitExceeded,
} from '../../composition/backup-archive.js';
import {
  BackupOperationInProgress,
  BackupPathInvalid,
  BackupSecurityReconciliationFailed,
  RestoreSwitchFailed,
} from '../../composition/backup-restore.js';
import { NeedsAttentionCursorInvalid } from '../../support/needs-attention.js';

function backupErrorResponse(
  reply: FastifyReply,
  error: unknown,
  sendError: SendError,
): FastifyReply | undefined {
  if (error instanceof BackupPathInvalid || error instanceof BackupArchiveInvalid) {
    return sendError(reply, 400, error.code);
  }
  if (error instanceof BackupAuthenticationFailed) return sendError(reply, 400, error.code);
  if (error instanceof BackupResourceLimitExceeded) return sendError(reply, 413, error.code);
  if (error instanceof BackupKeyMissing || error instanceof BackupKeyInvalid) {
    return sendError(reply, 409, error.code);
  }
  if (error instanceof BackupArchiveIncompatible) return sendError(reply, 409, error.code);
  if (error instanceof BackupSecurityReconciliationFailed) return sendError(reply, 409, error.code);
  if (error instanceof RestoreSwitchFailed) return sendError(reply, 500, error.code);
  if (error instanceof BackupOperationInProgress) return sendError(reply, 409, error.code);
  return undefined;
}

type SystemRouteContext = VerticalRouteContext<
  | 'activityLog'
  | 'backupRestore'
  | 'diagnosticsReadModel'
  | 'needsAttention'
  | 'sessionBootstrap'
  | 'sessions'
  | 'transaction',
  | 'canonicalAddress'
  | 'webSessionToken'
  | 'sessionPayload'
  | 'requireWebSession'
  | 'runRestoreExclusive'
>;

export function registerSystemRoutes(context: SystemRouteContext): void {
  const {
    app,
    options,
    canonicalAddress,
    webSessionToken,
    sessionPayload,
    requireWebSession,
    runRestoreExclusive,
    sendError,
  } = context;

  app.post('/api/v1/diagnostics/recheck', async (_request, reply) => {
    try {
      return DiagnosticsRecheckResponseSchema.parse(options.diagnosticsReadModel.recheck());
    } catch (error) {
      if (error instanceof DiagnosticsCheckFailed) return sendError(reply, 500, error.code);
      throw error;
    }
  });

  app.post('/api/v1/session/open-ticket', async (request, reply) => {
    const header = request.headers['x-sapilume-bootstrap'];
    const providedCredential = Array.isArray(header) ? header[0] : header;
    const ticket = options.sessionBootstrap.issueOpenTicket(providedCredential);
    if (!ticket) return sendError(reply, 401, 'WEB_BOOTSTRAP_CREDENTIAL_INVALID');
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
      ...sessionPayload(issued) as object,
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

  app.get('/api/v1/needs-attention', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({ cursor: z.string().min(1).max(4_096).optional() })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'NEEDS_ATTENTION_CURSOR_INVALID');
    try {
      return NeedsAttentionPageSchema.parse(options.needsAttention.pageOpen(
        parsed.data.cursor === undefined ? {} : { cursor: parsed.data.cursor },
      ));
    } catch (error) {
      if (error instanceof NeedsAttentionCursorInvalid) {
        return sendError(reply, 400, 'NEEDS_ATTENTION_CURSOR_INVALID');
      }
      throw error;
    }
  });

  app.post('/api/v1/needs-attention/dismiss', async (request, reply) => {
    const parsed = z.object({ issueId: z.string().min(1) }).strict().safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'NEEDS_ATTENTION_COMMAND_INVALID');
    const dismissed = options.transaction(() => {
      if (!options.needsAttention.dismiss(parsed.data.issueId)) return false;
      options.activityLog.record(
        'NEEDS_ATTENTION_DISMISSED',
        'issue',
        parsed.data.issueId,
        'dismissed',
      );
      return true;
    });
    if (!dismissed) return sendError(reply, 404, 'NEEDS_ATTENTION_NOT_FOUND');
    return { ok: true };
  });

  app.post('/api/v1/backup/create', async (request, reply) => {
    const parsed = BackupCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    try {
      const result = await options.backupRestore.create(parsed.data);
      return BackupCreateResponseSchema.parse(result);
    } catch (error) {
      const mapped = backupErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });

  app.get('/api/v1/backup/status', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return BackupOperationProgressSchema.parse(options.backupRestore.status());
  });

  app.post('/api/v1/backup/restore', async (request, reply) => {
    const parsed = BackupRestoreCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    if (options.sessions.verify(webSessionToken(request)) === null) {
      return sendError(reply, 401, 'WEB_SESSION_INVALID');
    }
    try {
      const result = await options.backupRestore.restore(parsed.data, (operation) =>
        runRestoreExclusive(request.id, operation),
      );
      const issued = options.sessions.issue();
      return BackupRestoreResponseSchema.parse({
        ...result,
        session: {
          ...sessionPayload(issued) as object,
          sessionToken: `${issued.sessionId}.${issued.secret}`,
        },
      });
    } catch (error) {
      const mapped = backupErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });

  app.get('/api/v1/diagnostics/f1', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return F1DiagnosticsResponseSchema.parse(options.diagnosticsReadModel.f1Summary());
  });
}
