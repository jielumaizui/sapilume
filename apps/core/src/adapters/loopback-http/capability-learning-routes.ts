import { z } from 'zod';
import { CapabilityLearningCommandSchema } from '../../modules/evolution/capability-learning-contract.js';
import type { VerticalRouteContext } from './route-context.js';

type LearningRoutes = VerticalRouteContext<'capabilityLearning', 'requireWebSession'>;
const paramsSchema = z.object({ id: z.string().uuid() }).strict();
const cancelSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
const base = '/api/v1/improvements/capability-learning-attempts';

export function registerCapabilityLearningRoutes({ app, options, requireWebSession, sendError }: LearningRoutes): void {
  app.post(base, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const command = CapabilityLearningCommandSchema.safeParse(request.body);
    if (!command.success) return sendError(reply, 400, 'CAPABILITY_LEARNING_REQUEST_INVALID');
    try {
      const attempt = options.capabilityLearning.accept('WORKSHOP', command.data);
      return reply.code(202).send(options.capabilityLearning.read(attempt.learningAttemptId));
    } catch (error) {
      if (!(error instanceof Error) || !/^(CAPABILITY_LEARNING_|CAPABILITY_BUILD_)/u.test(error.message)) throw error;
      return sendError(reply, /CONFLICT|BUSY/u.test(error.message) ? 409 : 422, error.message);
    }
  });
  app.get(`${base}/:id`, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'CAPABILITY_LEARNING_ID_INVALID');
    return options.capabilityLearning.read(params.data.id) ?? sendError(reply, 404, 'CAPABILITY_LEARNING_NOT_FOUND');
  });
  app.post(`${base}/:id/cancel`, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params);
    const command = cancelSchema.safeParse(request.body);
    if (!params.success || !command.success) return sendError(reply, 400, 'CAPABILITY_LEARNING_CANCEL_INVALID');
    try {
      return options.capabilityLearning.cancel(params.data.id, command.data.expectedRevision) ?? sendError(reply, 404, 'CAPABILITY_LEARNING_NOT_FOUND');
    } catch (error) {
      if (error instanceof Error && ['CAPABILITY_LEARNING_REVISION_CONFLICT', 'CAPABILITY_LEARNING_TERMINAL'].includes(error.message))
        return sendError(reply, 409, error.message);
      throw error;
    }
  });
}
