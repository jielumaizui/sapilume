import {
  DiagnosticsFullResponseSchema,
  F1DiagnosticsResponseSchema,
  SupportBundleCreateCommandSchema,
  SupportBundleCreateResponseSchema,
  SupportBundlePreviewSchema,
} from './contracts/diagnostics.js';
import type { VerticalRouteContext } from './route-context.js';
import { SupportBundleInvalid } from '../../composition/support-bundle.js';

type DiagnosticsRouteContext = VerticalRouteContext<
  'diagnosticsReadModel' | 'supportBundle',
  'requireWebSession'
>;

/** Sole HTTP owner for every diagnostics route. */
export function registerDiagnosticsRoutes(context: DiagnosticsRouteContext): void {
  const { app, options, requireWebSession } = context;

  app.get('/api/v1/diagnostics/f1', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return F1DiagnosticsResponseSchema.parse(options.diagnosticsReadModel.f1Summary());
  });

  app.post('/api/v1/diagnostics/recheck', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return DiagnosticsFullResponseSchema.parse(await options.diagnosticsReadModel.fullRecheck());
  });

  app.post('/api/v1/diagnostics/support/preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return SupportBundlePreviewSchema.parse(await options.supportBundle.preview());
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
