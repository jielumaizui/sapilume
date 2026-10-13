import { z } from 'zod';
import { CorrectProblemAssociationSchema } from '../../modules/cognition/problem-association.js';
import type { VerticalRouteContext } from './route-context.js';

export function registerProblemAssociationRoutes({
  app,
  options,
  requireWebSession,
  sendError,
}: VerticalRouteContext<'capabilityCommands', 'requireWebSession'>): void {
  app.get('/api/v1/problems/:id/episodes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ id: z.string().uuid() }).strict().safeParse(request.params);
    const query = z
      .object({ beforeCreatedAtMs: z.coerce.number().int().optional(), beforeEpisodeId: z.string().uuid().optional() })
      .strict()
      .refine((value) => (value.beforeCreatedAtMs === undefined) === (value.beforeEpisodeId === undefined))
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'PROBLEM_EPISODE_PAGE_INVALID');
    return (
      options.capabilityCommands.associations.list(
        params.data.id,
        query.data.beforeCreatedAtMs === undefined
          ? null
          : {
              createdAtMs: query.data.beforeCreatedAtMs,
              episodeId: query.data.beforeEpisodeId!,
            },
      ) ?? sendError(reply, 404, 'PROBLEM_NOT_FOUND')
    );
  });
  app.post('/api/v1/problem-episodes/association-corrections', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const input = CorrectProblemAssociationSchema.safeParse(request.body);
    if (!input.success) return sendError(reply, 400, 'PROBLEM_ASSOCIATION_INVALID');
    try {
      return options.capabilityCommands.associations.correct(input.data);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('PROBLEM_ASSOCIATION_'))
        return sendError(reply, /CONFLICT|NOT_TERMINAL/.test(error.message) ? 409 : 422, error.message);
      throw error;
    }
  });
}
