import { z } from 'zod';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import {
  JudgmentStandardAdmissionStale,
  JudgmentStandardConflict,
  JudgmentStandardDisabled,
  JudgmentStandardStaleBaseRevision,
} from '../../modules/cognition/judgment-standards.js';
import {
  ConfigureP5SettingsRequestSchema,
  CorrectJudgmentStandardRequestSchema,
  CreateJudgmentStandardRequestSchema,
  JudgmentStandardCommandResponseSchema,
  JudgmentStandardViewSchema,
  P5SettingsResponseSchema,
} from './contracts/judgment.js';
import type { VerticalRouteContext } from './route-context.js';

type JudgmentRouteContext = VerticalRouteContext<'judgmentStandards' | 'p5Settings', 'requireWebSession'>;

export function registerJudgmentRoutes(context: JudgmentRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;
  const paramsSchema = z.object({ cognitionId: z.string().min(1).max(256) }).strict();
  const commandFailure = (reply: Parameters<typeof sendError>[0], error: unknown) => {
    if (error instanceof JudgmentStandardDisabled) return sendError(reply, 409, error.code);
    if (
      error instanceof JudgmentStandardConflict ||
      error instanceof JudgmentStandardStaleBaseRevision ||
      error instanceof JudgmentStandardAdmissionStale ||
      error instanceof ConfigurationRevisionConflict
    ) {
      return sendError(reply, 409, error instanceof ConfigurationRevisionConflict ? 'P5_SETTINGS_REVISION_CONFLICT' : error.code);
    }
    throw error;
  };

  app.get('/api/v1/p5/settings', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return P5SettingsResponseSchema.parse({ ...options.p5Settings.read(), restoreEpoch: options.judgmentStandards.restoreEpoch() });
  });

  app.post('/api/v1/p5/settings', async (request, reply) => {
    const parsed = ConfigureP5SettingsRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'P5_SETTINGS_INVALID');
    try {
      return P5SettingsResponseSchema.parse({
        ...options.p5Settings.configure(parsed.data),
        restoreEpoch: options.judgmentStandards.restoreEpoch(),
      });
    } catch (error) {
      return commandFailure(reply, error);
    }
  });

  app.post('/api/v1/cognition/judgment-standards', async (request, reply) => {
    const parsed = CreateJudgmentStandardRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'JUDGMENT_STANDARD_COMMAND_INVALID');
    try {
      return JudgmentStandardCommandResponseSchema.parse(options.judgmentStandards.create(parsed.data));
    } catch (error) {
      return commandFailure(reply, error);
    }
  });

  app.post('/api/v1/cognition/judgment-standards/:cognitionId/corrections', async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const body = CorrectJudgmentStandardRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'JUDGMENT_STANDARD_COMMAND_INVALID');
    try {
      return JudgmentStandardCommandResponseSchema.parse(options.judgmentStandards.correct({ ...body.data, cognitionId: params.data.cognitionId }));
    } catch (error) {
      return commandFailure(reply, error);
    }
  });

  app.get('/api/v1/cognition/judgment-standards/:cognitionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'JUDGMENT_STANDARD_QUERY_INVALID');
    const standard = options.judgmentStandards.read(params.data.cognitionId);
    return standard === null ? sendError(reply, 404, 'JUDGMENT_STANDARD_NOT_FOUND') : JudgmentStandardViewSchema.parse(standard);
  });
}
