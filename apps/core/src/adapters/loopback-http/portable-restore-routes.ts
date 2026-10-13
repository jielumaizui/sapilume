import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import { PortableArchiveFileIdentityInvalid } from '../../composition/portable-archive-file-identity.js';
import { PortableArchiveFormatError } from '../../composition/portable-archive-format.js';
import { PortableArchiveRestoreError } from '../../composition/portable-archive-restore.js';
import { PortableArchiveSemanticError } from '../../composition/portable-archive-semantic.js';
import { PortableRestoreTargetRejected } from '../../composition/portable-restore-empty-target.js';
import {
  PortableRestoreAcceptedResponseSchema,
  PortableRestoreCancelledResponseSchema,
  PortableRestoreConfirmCommandSchema,
  PortableRestoreOperationParamsSchema,
  PortableRestorePreviewCommandSchema,
  PortableRestorePreviewResponseSchema,
} from './contracts/portable-restore.js';
import type { VerticalRouteContext } from './route-context.js';

type PortableRestoreRouteContext = VerticalRouteContext<'portableRestore' | 'userControl', 'runMutationExclusive'>;

function isRestoreRejection(error: unknown): boolean {
  return (
    error instanceof PortableArchiveRestoreError ||
    error instanceof PortableArchiveFileIdentityInvalid ||
    error instanceof PortableArchiveFormatError ||
    error instanceof PortableArchiveSemanticError ||
    error instanceof PortableRestoreTargetRejected ||
    (error instanceof Error && /^PORTABLE_[A-Z0-9_]+(?::|$)/u.test(error.message))
  );
}

function previewRejectionCode(error: unknown): string {
  if (error instanceof PortableRestoreTargetRejected || (error instanceof PortableArchiveRestoreError && /empty bootstrap|empty target/u.test(error.message))) {
    return 'PORTABLE_RESTORE_TARGET_NOT_EMPTY';
  }
  if (error instanceof PortableArchiveFileIdentityInvalid || error instanceof PortableArchiveFormatError || error instanceof PortableArchiveSemanticError) {
    return 'PORTABLE_RESTORE_ARCHIVE_INVALID';
  }
  return 'PORTABLE_RESTORE_PREVIEW_REJECTED';
}

interface AcceptedResponseCompletion {
  acceptHandoff(): void;
  rejectHandoff(): void;
}

function observeAcceptedResponseCompletion(
  reply: Parameters<PortableRestoreRouteContext['sendError']>[0],
  finishAcceptedResponse: () => void,
): AcceptedResponseCompletion {
  let handoffAccepted = false;
  let responseTerminal = false;
  let completed = false;
  const cleanup = (): void => {
    reply.raw.removeListener('finish', observeTerminal);
    reply.raw.removeListener('close', observeTerminal);
  };
  const complete = (): void => {
    if (completed || !handoffAccepted || !responseTerminal) return;
    completed = true;
    cleanup();
    finishAcceptedResponse();
  };
  const observeTerminal = (): void => {
    responseTerminal = true;
    complete();
  };
  reply.raw.once('finish', observeTerminal);
  reply.raw.once('close', observeTerminal);
  if (reply.raw.writableEnded || reply.raw.writableFinished || reply.raw.destroyed) observeTerminal();
  return {
    acceptHandoff: () => {
      handoffAccepted = true;
      complete();
    },
    rejectHandoff: () => {
      if (handoffAccepted) return;
      completed = true;
      cleanup();
    },
  };
}

export function registerPortableRestoreRoutes(context: PortableRestoreRouteContext): void {
  const { app, options, runMutationExclusive, sendError } = context;
  const currentUserId = (): string => options.userControl.getState().userId;

  app.post('/api/v1/portable-restores/preview', async (request, reply) => {
    const parsed = PortableRestorePreviewCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PORTABLE_RESTORE_COMMAND_INVALID');
    if (options.portableRestore === null) return sendError(reply, 409, 'PORTABLE_RESTORE_LIFECYCLE_REQUIRED');
    let preview: Awaited<ReturnType<typeof options.portableRestore.preview>> | null = null;
    try {
      await runMutationExclusive(request.id, async () => {
        preview = await options.portableRestore!.preview({
          userId: currentUserId(),
          archivePath: parsed.data.archivePath,
          passphrase: parsed.data.passphrase,
          nowMs: Date.now(),
        });
      });
      const result = preview!;
      return PortableRestorePreviewResponseSchema.parse({
        preview: {
          operationId: result.operationId,
          previewBindingDigest: result.previewBindingDigest,
          format: result.archive.publicHeader.format,
          formatVersion: result.archive.publicHeader.formatVersion,
          cutCreatedAtMs: result.archive.cutCreatedAtMs,
          databaseSchemaVersion: result.archive.databaseSchemaVersion,
          restoreEpoch: result.archive.restoreEpoch,
          ownerRecordCount: result.archive.ownerRecordCount,
          contentCount: result.archive.contentCount,
          contentBytes: result.archive.contentBytes,
          source: result.archive.producer,
          compatibility: {
            status: 'SUPPORTED',
            targetDatabaseSchemaVersion: result.targetDatabaseSchemaVersion,
            connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
            ownerSegmentVersion: 1,
          },
          resources: {
            archiveBytes: result.archiveFileBytes,
            authenticatedLogicalBytes: result.archive.ownerRecordBytes + result.archive.contentBytes,
          },
          exclusions: result.archive.exclusions,
          target: {
            bootstrapUserWillBeReplaced: true,
            discardedRows: result.target.discardedRows,
            rebuildableRows: result.target.rebuildableRows,
          },
        },
      });
    } catch (error) {
      if (!isRestoreRejection(error)) throw error;
      return sendError(reply, 409, previewRejectionCode(error));
    }
  });

  app.post('/api/v1/portable-restores/:operationId/confirm', async (request, reply) => {
    const params = PortableRestoreOperationParamsSchema.safeParse(request.params);
    const parsed = PortableRestoreConfirmCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'PORTABLE_RESTORE_COMMAND_INVALID');
    if (options.portableRestore === null) return sendError(reply, 409, 'PORTABLE_RESTORE_LIFECYCLE_REQUIRED');
    const coordinator = options.portableRestore;
    const completion = observeAcceptedResponseCompletion(reply, () => coordinator.finishAcceptedResponse());
    let accepted: Awaited<ReturnType<typeof options.portableRestore.confirm>> | null = null;
    try {
      await runMutationExclusive(request.id, async () => {
        accepted = await coordinator.confirm({
          userId: currentUserId(),
          operationId: params.data.operationId,
          previewBindingDigest: parsed.data.previewBindingDigest,
          archivePath: parsed.data.archivePath,
          passphrase: parsed.data.passphrase,
          nowMs: Date.now(),
        });
      });
      completion.acceptHandoff();
      const response = PortableRestoreAcceptedResponseSchema.parse(accepted);
      return reply.code(202).send(response);
    } catch (error) {
      completion.rejectHandoff();
      if (!isRestoreRejection(error)) throw error;
      return sendError(reply, 409, 'PORTABLE_RESTORE_CONFIRM_REJECTED');
    }
  });

  app.post('/api/v1/portable-restores/:operationId/cancel', async (request, reply) => {
    const params = PortableRestoreOperationParamsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'PORTABLE_RESTORE_COMMAND_INVALID');
    if (options.portableRestore === null) return sendError(reply, 409, 'PORTABLE_RESTORE_LIFECYCLE_REQUIRED');
    try {
      await runMutationExclusive(request.id, async () => {
        options.portableRestore!.cancel({
          userId: currentUserId(),
          operationId: params.data.operationId,
          nowMs: Date.now(),
        });
      });
      return PortableRestoreCancelledResponseSchema.parse({ operationId: params.data.operationId, state: 'CANCELLED' });
    } catch (error) {
      if (!isRestoreRejection(error)) throw error;
      return sendError(reply, 409, 'PORTABLE_RESTORE_CANCEL_REJECTED');
    }
  });
}
