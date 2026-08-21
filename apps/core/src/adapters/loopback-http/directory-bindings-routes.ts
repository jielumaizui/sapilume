import { z } from 'zod';
import { dataUseOverviews } from './browser-view-mappers.js';
import {
  CreateDirectoryBindingCommandSchema,
  DirectoryBindingDetailResponseSchema,
  DirectoryBindingMutationResponseSchema,
  DirectoryBindingPreviewCommandSchema,
  DirectoryBindingPreviewResponseSchema,
  DirectoryBindingViewSchema,
  DirectoryBindingsResponseSchema,
  DirectoryScanResponseSchema,
  DirectoryScanViewSchema,
  RequestDirectoryScanCommandSchema,
  RetireDirectoryBindingCommandSchema,
  RetireDirectoryBindingResponseSchema,
  type DirectoryBindingView,
  type DirectoryScanView,
} from './contracts/directory-bindings.js';
import type { VerticalRouteContext } from './route-context.js';
import type { DirectoryBindingRecord, DirectoryScanOperationRecord } from '../../modules/source-evidence/source-directory-contract.js';
import {
  DirectoryBindingInvalid,
  DirectoryBindingSuspended,
  DirectoryBindingUnknown,
  DirectorySyncNotAuthorized,
} from '../../modules/source-evidence/source-directory-contract.js';
import { recordActivityAfterCommit } from '../../support/activity-log-support.js';

type DirectoryRouteContext = VerticalRouteContext<
  'activityLog' | 'dataLifecycle' | 'needsAttention' | 'sourceDirectorySync' | 'sourceEvidence' | 'transaction' | 'userControl',
  'requireWebSession'
>;

const encodeEntryCursor = (relativePath: string): string => Buffer.from(relativePath, 'utf8').toString('base64url');
const decodeEntryCursor = (cursor: string | undefined): string | null => {
  if (cursor === undefined) return null;
  if (Buffer.byteLength(cursor, 'utf8') > 4_096) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    return decoded.length > 0 && decoded.length <= 1_024 ? decoded : null;
  } catch {
    return null;
  }
};

function scanView(operation: DirectoryScanOperationRecord): DirectoryScanView {
  return DirectoryScanViewSchema.parse({
    operationId: operation.operationId,
    scanGeneration: operation.scanGeneration,
    state: operation.state,
    counts: operation.counts,
    lastErrorCode: operation.lastErrorCode,
    startedAtMs: operation.startedAtMs,
    finishedAtMs: operation.finishedAtMs,
  });
}

/** Directory binding/scan routes; every GET is a pure owner read (zero writes). */
export function registerDirectoryBindingRoutes(context: DirectoryRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  const bindingView = (binding: DirectoryBindingRecord): DirectoryBindingView => {
    const grant = options.dataLifecycle
      .listUseOverviews()
      .find((overview) => overview.useKind === 'DIRECTORY_SYNC')
      ?.grants.find(
        (candidate) => candidate.state === 'granted' && candidate.scope.binding.mode === 'EXACT' && candidate.scope.binding.value === binding.bindingId,
      );
    const latest = options.sourceEvidence.directorySync.latestScanOperation(binding.bindingId);
    return DirectoryBindingViewSchema.parse({
      bindingId: binding.bindingId,
      rootPath: binding.rootPath,
      state: binding.state,
      scanGeneration: binding.scanGeneration,
      grantPermissionId: grant?.permissionId ?? null,
      activeSourceCount: options.sourceEvidence.directorySync.directoryActiveSourceCount(binding.bindingId),
      createdAtMs: binding.createdAtMs,
      updatedAtMs: binding.updatedAtMs,
      latestScan: latest === null ? null : scanView(latest),
    });
  };

  app.post('/api/v1/directory-bindings/preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = DirectoryBindingPreviewCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DIRECTORY_BINDING_COMMAND_INVALID');
    try {
      const preview = await options.sourceDirectorySync.previewDirectoryBinding({
        userId: options.userControl.getState().userId,
        rootPath: parsed.data.rootPath,
      });
      return DirectoryBindingPreviewResponseSchema.parse({
        rootPath: preview.rootPath,
        identityAvailable: preview.rootDev !== null && preview.rootIno !== null,
        existingBindingId: preview.existingBindingId,
        totalFiles: preview.totalFiles,
        totalDirectories: preview.totalDirectories,
        supportedFiles: preview.supportedFiles,
        unsupportedFiles: preview.unsupportedFiles,
        oversizeFiles: preview.oversizeFiles,
        unreadableDirectories: preview.unreadableDirectories,
        truncated: preview.truncated,
      });
    } catch (error) {
      if (error instanceof DirectoryBindingInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.post('/api/v1/directory-bindings', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = CreateDirectoryBindingCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DIRECTORY_BINDING_COMMAND_INVALID');
    try {
      const result = options.sourceDirectorySync.authorizeBindAndScan({
        userId: options.userControl.getState().userId,
        rootPath: parsed.data.rootPath,
      });
      // The scan request bumps the binding generation inside the same
      // transaction; the view re-reads the committed row.
      const committed = options.sourceEvidence.directorySync.directoryBinding(result.binding.bindingId);
      if (committed === null) return sendError(reply, 404, 'DIRECTORY_BINDING_UNKNOWN');
      await recordActivityAfterCommit(
        options,
        'DIRECTORY_BOUND',
        'directory-binding',
        result.binding.bindingId,
        `${result.binding.rootPath} bound (scan generation ${result.scan.scanGeneration})`,
      );
      return DirectoryBindingMutationResponseSchema.parse({
        binding: bindingView(committed),
        scan: scanView(result.scan),
        dataUses: dataUseOverviews(options.dataLifecycle),
      });
    } catch (error) {
      if (error instanceof DirectoryBindingInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.get('/api/v1/directory-bindings', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const bindings = options.sourceEvidence.directorySync.listDirectoryBindings(options.userControl.getState().userId);
    return DirectoryBindingsResponseSchema.parse({
      bindings: bindings.map(bindingView),
    });
  });

  app.get('/api/v1/directory-bindings/:bindingId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ bindingId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({
        cursor: z.string().min(1).max(4_096).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'DIRECTORY_BINDING_QUERY_INVALID');
    if (query.data.cursor !== undefined && decodeEntryCursor(query.data.cursor) === null) {
      return sendError(reply, 400, 'DIRECTORY_ENTRY_CURSOR_INVALID');
    }
    const binding = options.sourceEvidence.directorySync.directoryBinding(params.data.bindingId);
    if (binding === null) return sendError(reply, 404, 'DIRECTORY_BINDING_UNKNOWN');
    const page = options.sourceEvidence.directorySync.directoryEntriesPage({
      bindingId: binding.bindingId,
      afterRelativePath: decodeEntryCursor(query.data.cursor),
      limit: query.data.limit + 1,
    });
    const entries = page.slice(0, query.data.limit);
    const last = entries.at(-1);
    return DirectoryBindingDetailResponseSchema.parse({
      binding: bindingView(binding),
      entries: entries.map((entry) => ({
        relativePath: entry.relativePath,
        identityQuality: entry.identityQuality,
        byteLength: entry.byteLength,
        contentSha256: entry.contentSha256,
        sourceId: entry.sourceId,
        lastOutcome: entry.lastOutcome,
        lastScanGeneration: entry.lastScanGeneration,
        updatedAtMs: entry.updatedAtMs,
      })),
      nextCursor: page.length > query.data.limit && last !== undefined ? encodeEntryCursor(last.relativePath) : null,
      totalEntries: options.sourceEvidence.directorySync.directoryEntryCount(binding.bindingId),
    });
  });

  app.post('/api/v1/directory-bindings/:bindingId/scans', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ bindingId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = RequestDirectoryScanCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'DIRECTORY_SCAN_COMMAND_INVALID');
    try {
      const scan = options.sourceDirectorySync.requestDirectoryScan({
        bindingId: params.data.bindingId,
      });
      const binding = options.sourceEvidence.directorySync.directoryBinding(params.data.bindingId);
      if (binding === null) return sendError(reply, 404, 'DIRECTORY_BINDING_UNKNOWN');
      return DirectoryScanResponseSchema.parse({
        binding: bindingView(binding),
        scan: scanView(scan),
      });
    } catch (error) {
      if (error instanceof DirectoryBindingUnknown) return sendError(reply, 404, error.code);
      if (error instanceof DirectoryBindingSuspended) return sendError(reply, 409, error.code);
      if (error instanceof DirectorySyncNotAuthorized) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/directory-bindings/:bindingId/retire', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ bindingId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = RetireDirectoryBindingCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'DIRECTORY_RETIRE_COMMAND_INVALID');
    const existing = options.sourceEvidence.directorySync.directoryBinding(params.data.bindingId);
    if (existing === null) return sendError(reply, 404, 'DIRECTORY_BINDING_UNKNOWN');
    if (!parsed.data.confirm) {
      // Preview semantics: report the drain denominator, execute nothing.
      return RetireDirectoryBindingResponseSchema.parse({
        executed: false,
        binding: bindingView(existing),
        drainSourceCount: options.sourceEvidence.directorySync.directoryActiveSourceCount(existing.bindingId),
      });
    }
    try {
      const drainSourceCount = options.sourceEvidence.directorySync.directoryActiveSourceCount(existing.bindingId);
      if (parsed.data.expectedDrainSourceCount !== undefined && parsed.data.expectedDrainSourceCount !== drainSourceCount) {
        return sendError(reply, 409, 'DIRECTORY_RETIRE_DRIFT', {
          actualDrainSourceCount: drainSourceCount,
        });
      }
      const retired = options.sourceDirectorySync.retireDirectoryBinding({
        bindingId: existing.bindingId,
      });
      await recordActivityAfterCommit(
        options,
        'DIRECTORY_RETIRED',
        'directory-binding',
        retired.bindingId,
        `${retired.rootPath} retired (${drainSourceCount} source(s) drained)`,
      );
      return RetireDirectoryBindingResponseSchema.parse({
        executed: true,
        binding: bindingView(retired),
        drainSourceCount,
      });
    } catch (error) {
      if (error instanceof DirectoryBindingUnknown) return sendError(reply, 404, error.code);
      if (error instanceof DirectoryBindingInvalid) return sendError(reply, 409, error.code);
      throw error;
    }
  });
}
