import {
  PortableRestoreAcceptedResponseSchema,
  PortableRestoreCancelledResponseSchema,
  PortableRestoreConfirmCommandSchema,
  PortableRestoreOperationParamsSchema,
  PortableRestorePreviewCommandSchema,
  PortableRestorePreviewResponseSchema,
} from './contracts/portable-restore.js';
import type { VerticalRouteContext } from './route-context.js';
import { PortableArchiveRestoreError } from '../../composition/portable-archive-restore.js';
import { PortableArchiveFileIdentityInvalid } from '../../composition/portable-archive-file-identity.js';
import { PortableArchiveFormatError } from '../../composition/portable-archive-format.js';
import { PortableArchiveSemanticError } from '../../composition/portable-archive-semantic.js';
import { PortableRestoreTargetRejected } from '../../composition/portable-restore-empty-target.js';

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
            targetDatabaseSchemaVersion: 31,
            connectorVersion: 14,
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
    let accepted: Awaited<ReturnType<typeof options.portableRestore.confirm>> | null = null;
    try {
      await runMutationExclusive(request.id, async () => {
        accepted = await options.portableRestore!.confirm({
          userId: currentUserId(),
          operationId: params.data.operationId,
          previewBindingDigest: parsed.data.previewBindingDigest,
          archivePath: parsed.data.archivePath,
          passphrase: parsed.data.passphrase,
          nowMs: Date.now(),
        });
      });
      const response = PortableRestoreAcceptedResponseSchema.parse(accepted);
      const coordinator = options.portableRestore;
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        coordinator.finishAcceptedResponse();
      };
      reply.raw.once('finish', finish);
      reply.raw.once('close', finish);
      return reply.code(202).send(response);
    } catch (error) {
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
