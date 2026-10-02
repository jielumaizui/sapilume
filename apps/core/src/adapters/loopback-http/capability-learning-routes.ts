import { z } from 'zod';
import { CapabilityLearningCommandSchema } from '../../modules/evolution/capability-learning-contract.js';
import { EvolutionCommandConflict } from '../../modules/evolution/evolution.js';
import { CapabilityActivationCommandSchema } from '../../modules/evolution/evolution-capability-contract.js';
import { ProductChangeContinuationSchema } from '../../modules/evolution/product-change-proposal.js';
import { LearningMethodActivationCommandSchema, LearningMethodRollbackCommandSchema } from '../../modules/evolution/evolution-learning-method.js';
import type { VerticalRouteContext } from './route-context.js';

type LearningRoutes = VerticalRouteContext<'capabilityLearning' | 'evolution', 'requireWebSession'>;
const paramsSchema = z.object({ id: z.string().uuid() }).strict();
const cancelSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
const base = '/api/v1/improvements/capability-learning-attempts';

export function registerCapabilityLearningRoutes({ app, options, requireWebSession, sendError }: LearningRoutes): void {
  app.get('/api/v1/improvements/learning-method-opportunity', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return { ...options.capabilityLearning.learningMethodOpportunity(), ...options.evolution.learningMethodStatus() };
  });
  app.post('/api/v1/improvements/learning-methods/:id/activate', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params),
      command = LearningMethodActivationCommandSchema.safeParse(request.body);
    if (!params.success || !command.success) return sendError(reply, 400, 'LEARNING_METHOD_ACTIVATION_INVALID');
    try {
      return options.evolution.activateLearningMethod(params.data.id, command.data);
    } catch (error) {
      if (error instanceof EvolutionCommandConflict) return sendError(reply, 409, 'LEARNING_METHOD_ACTIVATION_CONFLICT');
      throw error;
    }
  });
  app.post('/api/v1/improvements/learning-methods/rollback', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const command = LearningMethodRollbackCommandSchema.safeParse(request.body);
    if (!command.success) return sendError(reply, 400, 'LEARNING_METHOD_ROLLBACK_INVALID');
    try {
      return options.evolution.rollbackLearningMethod(command.data);
    } catch (error) {
      if (error instanceof EvolutionCommandConflict) return sendError(reply, 409, 'LEARNING_METHOD_ROLLBACK_CONFLICT');
      throw error;
    }
  });
  app.get('/api/v1/improvements/capabilities', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(30).default(20),
        activeOnly: z.literal('true').optional(),
        afterCreatedAtMs: z.coerce.number().int().nonnegative().optional(),
        afterEvaluationId: z.string().uuid().optional(),
      })
      .strict()
      .refine((value) => (value.afterCreatedAtMs === undefined) === (value.afterEvaluationId === undefined))
      .safeParse(request.query);
    if (!query.success) return sendError(reply, 400, 'CAPABILITY_LIBRARY_QUERY_INVALID');
    return options.evolution.listCapabilities(
      query.data.afterCreatedAtMs === undefined ? null : { createdAtMs: query.data.afterCreatedAtMs, evaluationId: query.data.afterEvaluationId! },
      query.data.limit,
      query.data.activeOnly === 'true',
    );
  });
  app.post('/api/v1/improvements/capabilities/:id/activate', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params),
      command = CapabilityActivationCommandSchema.safeParse(request.body);
    if (!params.success || !command.success) return sendError(reply, 400, 'CAPABILITY_ACTIVATION_INVALID');
    try {
      return options.evolution.activateCapability(params.data.id, command.data);
    } catch (error) {
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && /^CAPABILITY_ACTIVATION_/u.test(error.message)))
        return sendError(reply, 409, 'CAPABILITY_ACTIVATION_CONFLICT');
      throw error;
    }
  });
  app.post(base, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const command = CapabilityLearningCommandSchema.safeParse(request.body);
    if (!command.success) return sendError(reply, 400, 'CAPABILITY_LEARNING_REQUEST_INVALID');
    try {
      const attempt = options.capabilityLearning.accept('WORKSHOP', command.data);
      return reply.code(202).send(options.capabilityLearning.read(attempt.learningAttemptId));
    } catch (error) {
      if (!(error instanceof Error) || !/^(CAPABILITY_LEARNING_|CAPABILITY_BUILD_|LEARNING_METHOD_|CAPABILITY_LEARNER_)/u.test(error.message)) throw error;
      return sendError(reply, /CONFLICT|BUSY|GAP_REQUIRES_NEW_FACTS/u.test(error.message) ? 409 : 422, error.message);
    }
  });
  app.get(`${base}/:id`, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'CAPABILITY_LEARNING_ID_INVALID');
    return options.capabilityLearning.read(params.data.id) ?? sendError(reply, 404, 'CAPABILITY_LEARNING_NOT_FOUND');
  });
  app.post(`${base}/:id/product-change-result`, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params),
      input = ProductChangeContinuationSchema.safeParse(request.body);
    if (!params.success || !input.success) return sendError(reply, 400, 'CAPABILITY_PRODUCT_CHANGE_RESULT_INVALID');
    try {
      return options.capabilityLearning.linkProductChange(params.data.id, input.data) ?? sendError(reply, 404, 'CAPABILITY_LEARNING_NOT_FOUND');
    } catch (error) {
      if (error instanceof Error && /^CAPABILITY_(PRODUCT_CHANGE_|LEARNING_)/u.test(error.message))
        return sendError(reply, /CONFLICT/u.test(error.message) ? 409 : 422, error.message);
      throw error;
    }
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
