import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  BackupArchiveIncompatible,
  BackupArchiveInvalid,
  BackupAuthenticationFailed,
  BackupKeyInvalid,
  BackupKeyMissing,
  BackupResourceLimitExceeded,
} from '../../composition/backup-archive.js';
import { BackupOperationInProgress, BackupPathInvalid, BackupSecurityReconciliationFailed, RestoreSwitchFailed } from '../../composition/backup-restore.js';
import { RestoreCommittedCompletionFailed } from '../../composition/database-switch-contract.js';
import { openTicketUrl } from '../../composition/web-session-bootstrap.js';
import { synchronizeEvolutionAttention } from '../../support/evolution-attention-projection.js';
import { NeedsAttentionCursorInvalid } from '../../support/needs-attention.js';
import { requestHeaderGuards } from './application-admission.js';
import {
  BackupCreateCommandSchema,
  BackupCreateResponseSchema,
  BackupOperationProgressSchema,
  BackupRestoreCommandSchema,
  BackupRestoreResponseSchema,
  ControlCenterOpenTicketResponseSchema,
  ControlCenterSessionBootstrapSchema,
  NeedsAttentionPageSchema,
} from './contracts/system.js';
import type { SendError, VerticalRouteContext } from './route-context.js';

function backupErrorResponse(reply: FastifyReply, error: unknown, sendError: SendError): FastifyReply | undefined {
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
  if (error instanceof RestoreCommittedCompletionFailed) return sendError(reply, 500, error.code);
  if (error instanceof BackupOperationInProgress) return sendError(reply, 409, error.code);
  return undefined;
}

type SystemRouteContext = VerticalRouteContext<
  'activityLog' | 'backupRestore' | 'needsAttention' | 'evolution' | 'sessionBootstrap' | 'sessions' | 'transaction',
  'canonicalAddress' | 'webSessionToken' | 'sessionPayload' | 'requireWebSession' | 'requestSignal' | 'runRestoreExclusive'
>;

export function registerSystemRoutes(context: SystemRouteContext): void {
  const { app, options, canonicalAddress, webSessionToken, sessionPayload, requireWebSession, requestSignal, runRestoreExclusive, sendError } = context;

  app.post(
    '/api/v1/session/open-ticket',
    requestHeaderGuards((request, reply) => {
      const header = request.headers['x-sapilume-bootstrap'];
      if (!options.sessionBootstrap.acceptsCredential(Array.isArray(header) ? header[0] : header)) {
        sendError(reply.header('Connection', 'close'), 401, 'WEB_BOOTSTRAP_CREDENTIAL_INVALID');
        return false;
      }
      return true;
    }),
    async () => {
      const ticket = options.sessionBootstrap.issueOpenTicket();
      return ControlCenterOpenTicketResponseSchema.parse({
        openUrl: openTicketUrl(canonicalAddress, ticket),
      });
    },
  );

  app.post('/api/v1/session/bootstrap', async (request, reply) => {
    const body = request.body as unknown;
    const ticket = typeof body === 'object' && body !== null ? (body as { ticket?: unknown }).ticket : undefined;
    if (!options.sessionBootstrap.consumeOpenTicket(ticket)) {
      return sendError(reply, 401, 'WEB_BOOTSTRAP_TICKET_INVALID');
    }
    const issued = options.sessions.issue();
    return ControlCenterSessionBootstrapSchema.parse({
      ...(sessionPayload(issued) as object),
      sessionToken: `${issued.sessionId}.${issued.secret}`,
    });
  });

  app.get('/api/v1/session', async (request, reply) => {
    const token = webSessionToken(request);
    const existing = options.sessions.verify(token);
    if (!existing) {
      return sendError(reply, 401, token ? 'WEB_SESSION_INVALID' : 'WEB_SESSION_BOOTSTRAP_REQUIRED');
    }
    return sessionPayload(existing);
  });

  app.get('/api/v1/needs-attention', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({ cursor: z.string().min(1).max(4_096).optional() })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'NEEDS_ATTENTION_CURSOR_INVALID');
    try {
      synchronizeEvolutionAttention(options.evolution, options.needsAttention);
      return NeedsAttentionPageSchema.parse(options.needsAttention.pageOpen(parsed.data.cursor === undefined ? {} : { cursor: parsed.data.cursor }));
    } catch (error) {
      if (error instanceof NeedsAttentionCursorInvalid) {
        return sendError(reply, 400, 'NEEDS_ATTENTION_CURSOR_INVALID');
      }
      throw error;
    }
  });

  app.post('/api/v1/needs-attention/dismiss', async (request, reply) => {
    const parsed = z
      .object({ issueId: z.string().min(1) })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'NEEDS_ATTENTION_COMMAND_INVALID');
    const dismissed = options.transaction(() => {
      if (!options.needsAttention.dismiss(parsed.data.issueId)) return false;
      options.activityLog.record('NEEDS_ATTENTION_DISMISSED', 'issue', parsed.data.issueId, 'dismissed');
      return true;
    });
    if (!dismissed) return sendError(reply, 404, 'NEEDS_ATTENTION_NOT_FOUND');
    return { ok: true };
  });

  app.post('/api/v1/backup/create', async (request, reply) => {
    const parsed = BackupCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    try {
      const result = await options.backupRestore.create({ ...parsed.data, signal: requestSignal(request) });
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
    let committed = false;
    try {
      const result = await options.backupRestore.restore({ ...parsed.data, signal: requestSignal(request) }, (operation) =>
        runRestoreExclusive(request.id, operation),
      );
      committed = true;
      const issued = options.sessions.issue();
      return BackupRestoreResponseSchema.parse({
        ...result,
        session: {
          ...(sessionPayload(issued) as object),
          sessionToken: `${issued.sessionId}.${issued.secret}`,
        },
      });
    } catch (error) {
      if (committed) return backupErrorResponse(reply, new RestoreCommittedCompletionFailed(error), sendError);
      const mapped = backupErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });
}
