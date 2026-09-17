import { SupportBundleInvalid } from '../../composition/support-bundle.js';
import { DiagnosticsFullRunBusy } from '../../support/diagnostics-read-model.js';
import {
  DiagnosticsFullResponseSchema,
  F1DiagnosticsResponseSchema,
  StorageSummaryResponseSchema,
  StorageCleanupResponseSchema,
  SupportBundleCreateCommandSchema,
  SupportBundleCreateResponseSchema,
  SupportBundlePreviewSchema,
} from './contracts/diagnostics.js';
import type { VerticalRouteContext } from './route-context.js';

type DiagnosticsRouteContext = VerticalRouteContext<
  'diagnosticsReadModel' | 'supportBundle' | 'context' | 'evolution' | 'activityLog' | 'transaction',
  'requireWebSession' | 'requestSignal'
>;

/** Sole HTTP owner for every diagnostics route. */
export function registerDiagnosticsRoutes(context: DiagnosticsRouteContext): void {
  const { app, options, requireWebSession, requestSignal } = context;

  app.get('/api/v1/diagnostics/f1', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return F1DiagnosticsResponseSchema.parse(options.diagnosticsReadModel.f1Summary());
  });

  app.post('/api/v1/diagnostics/recheck', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    try {
      return DiagnosticsFullResponseSchema.parse(await options.diagnosticsReadModel.fullRecheck(requestSignal(request)));
    } catch (error) {
      if (error instanceof DiagnosticsFullRunBusy) return context.sendError(reply, 429, error.code);
      throw error;
    }
  });

  app.get('/api/v1/diagnostics/storage', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return StorageSummaryResponseSchema.parse(options.diagnosticsReadModel.storageSummary());
  });

  app.post('/api/v1/diagnostics/storage/cleanup', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return options.transaction(() => {
      const result = StorageCleanupResponseSchema.parse({
        expiredPacksRemoved: options.context.purgeExpired(),
        evolutionHistory: options.evolution.cleanupUnusedHistory(),
      });
      options.activityLog.record(
        'STORAGE_CLEANUP',
        'local_storage',
        'owned',
        `expiredPacks=${result.expiredPacksRemoved}; evolutionHistory=${result.evolutionHistory}`,
      );
      return result;
    });
  });

  app.post('/api/v1/diagnostics/support/preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    try {
      return SupportBundlePreviewSchema.parse(await options.supportBundle.preview(requestSignal(request)));
    } catch (error) {
      if (error instanceof DiagnosticsFullRunBusy) return context.sendError(reply, 429, error.code);
      throw error;
    }
  });

  app.post('/api/v1/diagnostics/support/create', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = SupportBundleCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) return context.sendError(reply, 400, 'SUPPORT_BUNDLE_COMMAND_INVALID');
    try {
      return SupportBundleCreateResponseSchema.parse(await options.supportBundle.create(parsed.data));
    } catch (error) {
      if (error instanceof SupportBundleInvalid) return context.sendError(reply, 400, error.code);
      throw error;
    }
  });
}
