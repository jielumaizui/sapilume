import { z } from 'zod';
import type { DirectoryBindingCursor, DirectoryBindingRecord, DirectoryScanOperationRecord } from '../../modules/source-evidence/source-directory-contract.js';
import {
  DirectoryBindingInvalid,
  DirectoryBindingSuspended,
  DirectoryBindingUnknown,
  DirectorySyncNotAuthorized,
} from '../../modules/source-evidence/source-directory-contract.js';
import { recordActivityAfterCommit } from '../../support/activity-log-support.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import {
  CreateDirectoryBindingCommandSchema,
  DirectoryBindingDetailResponseSchema,
  DirectoryBindingLookupCommandSchema,
  DirectoryBindingLookupResponseSchema,
  DirectoryBindingMutationResponseSchema,
  DirectoryBindingPreviewCommandSchema,
  DirectoryBindingPreviewResponseSchema,
  DirectoryBindingsResponseSchema,
  type DirectoryBindingView,
  DirectoryBindingViewSchema,
  DirectoryScanResponseSchema,
  type DirectoryScanView,
  DirectoryScanViewSchema,
  RequestDirectoryScanCommandSchema,
  RetireDirectoryBindingCommandSchema,
  RetireDirectoryBindingResponseSchema,
} from './contracts/directory-bindings.js';
import type { VerticalRouteContext } from './route-context.js';

type DirectoryRouteContext = VerticalRouteContext<
  'activityLog' | 'dataLifecycle' | 'needsAttention' | 'sourceDirectorySync' | 'sourceEvidence' | 'transaction' | 'userControl',
  'requireWebSession' | 'requestSignal'
>;

const DirectoryEntryCursorSchema = z.tuple([z.literal(1), z.number().int().nonnegative(), z.string().regex(/^[1-9][0-9]{0,18}$/u)]);
const encodeEntryCursor = (cursor: { readonly scanGeneration: number; readonly rowId: string }): string =>
  Buffer.from(JSON.stringify([1, cursor.scanGeneration, cursor.rowId]), 'utf8').toString('base64url');
const decodeEntryCursor = (cursor: string | undefined): { readonly scanGeneration: number; readonly rowId: string } | null => {
  if (cursor === undefined || !/^[A-Za-z0-9_-]+$/u.test(cursor)) return null;
  try {
    const parsed = DirectoryEntryCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    const value = { scanGeneration: parsed[1], rowId: parsed[2] };
    return encodeEntryCursor(value) === cursor ? value : null;
  } catch {
    return null;
  }
};

const DirectoryBindingCursorSchema = z.tuple([
  z.literal(1),
  z.union([z.literal(0), z.literal(1), z.literal(2)]),
  z.number().int().nonnegative(),
  z.string().min(1).max(4_096),
]);
const encodeBindingCursor = (cursor: DirectoryBindingCursor): string =>
  Buffer.from(JSON.stringify([1, cursor.stateRank, cursor.createdAtMs, cursor.bindingId]), 'utf8').toString('base64url');
const decodeBindingCursor = (cursor: string | undefined): DirectoryBindingCursor | null => {
  if (cursor === undefined || !/^[A-Za-z0-9_-]+$/u.test(cursor)) return null;
  try {
    const parsed = DirectoryBindingCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    const value = { stateRank: parsed[1], createdAtMs: parsed[2], bindingId: parsed[3] };
    return encodeBindingCursor(value) === cursor ? value : null;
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
  const { app, options, requireWebSession, requestSignal, sendError } = context;

  const directoryGrantByBinding = (): ReadonlyMap<string, string> => {
    const grants = new Map<string, string>();
    for (const grant of options.dataLifecycle.listCurrentGrantedGrants('DIRECTORY_SYNC', options.userControl.getState().userId)) {
      if (grant.scope.binding.mode === 'EXACT') grants.set(grant.scope.binding.value, grant.permissionId);
    }
    return grants;
  };
  const bindingView = (binding: DirectoryBindingRecord, grantByBinding = directoryGrantByBinding()): DirectoryBindingView => {
    const latest = options.sourceEvidence.directorySync.latestScanOperation(binding.bindingId);
    return DirectoryBindingViewSchema.parse({
      bindingId: binding.bindingId,
      rootPath: binding.rootPath,
      state: binding.state,
      scanGeneration: binding.scanGeneration,
      grantPermissionId: grantByBinding.get(binding.bindingId) ?? null,
      activeSourceCount: options.sourceEvidence.directorySync.directoryActiveSourceCount(binding.bindingId),
      createdAtMs: binding.createdAtMs,
      updatedAtMs: binding.updatedAtMs,
      latestScan: latest === null ? null : scanView(latest),
    });
  };

  // A bounded point read: canonical paths stay in the authenticated body rather than an encoded URL.
  app.post('/api/v1/directory-bindings/lookup', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = DirectoryBindingLookupCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DIRECTORY_BINDING_COMMAND_INVALID');
    const binding = options.sourceEvidence.directorySync.directoryBindingByRoot(options.userControl.getState().userId, parsed.data.rootPath);
    return DirectoryBindingLookupResponseSchema.parse({ bindingId: binding?.bindingId ?? null });
  });

  app.post('/api/v1/directory-bindings/preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = DirectoryBindingPreviewCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DIRECTORY_BINDING_COMMAND_INVALID');
    try {
      const preview = await options.sourceDirectorySync.previewDirectoryBinding({
        userId: options.userControl.getState().userId,
        rootPath: parsed.data.rootPath,
        signal: requestSignal(request),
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
    const query = z
      .object({ cursor: z.string().min(1).max(4_096).optional() })
      .strict()
      .safeParse(request.query);
    if (!query.success) return sendError(reply, 400, 'DIRECTORY_BINDING_QUERY_INVALID');
    const after = decodeBindingCursor(query.data.cursor);
    if (query.data.cursor !== undefined && after === null) return sendError(reply, 400, 'DIRECTORY_BINDING_CURSOR_INVALID');
    const page = options.sourceEvidence.directorySync.directoryBindingsPage({
      userId: options.userControl.getState().userId,
      after,
    });
    const grantByBinding = directoryGrantByBinding();
    return DirectoryBindingsResponseSchema.parse({
      bindings: page.bindings.map((binding) => bindingView(binding, grantByBinding)),
      nextCursor: page.nextCursor === null ? null : encodeBindingCursor(page.nextCursor),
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
      scanGeneration: binding.scanGeneration,
      after: decodeEntryCursor(query.data.cursor),
      limit: query.data.limit,
    });
    return DirectoryBindingDetailResponseSchema.parse({
      binding: bindingView(binding),
      cursorState: page.cursorState,
      entries: page.entries.map((entry) => ({
        relativePath: entry.relativePath,
        identityQuality: entry.identityQuality,
        byteLength: entry.byteLength,
        contentSha256: entry.contentSha256,
        sourceId: entry.sourceId,
        lastOutcome: entry.lastOutcome,
        lastScanGeneration: entry.lastScanGeneration,
        updatedAtMs: entry.updatedAtMs,
      })),
      nextCursor: page.nextCursor === null ? null : encodeEntryCursor(page.nextCursor),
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
