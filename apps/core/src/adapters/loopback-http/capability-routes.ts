import { z } from 'zod';
import { CreateProblemSchema } from '../../modules/cognition/problem-thread.js';
import { AcceptCapabilityTaskSchema, ContinueCapabilityTaskSchema, ReportProblemOutcomeSchema } from '../../modules/action/action-contract.js';
import type { VerticalRouteContext } from './route-context.js';

type CapabilityRouteContext = VerticalRouteContext<'capabilityCommands', 'requireWebSession'>;

const problemParams = z.object({ id: z.string().uuid() }).strict();
const listQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().max(512).optional(),
  })
  .strict();
const cursorValue = z.object({ updatedAtMs: z.number().int().nonnegative(), problemId: z.string().uuid() }).strict();
const executionParams = z.object({ id: z.string().uuid() }).strict();
const cancelSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();

export function registerCapabilityRoutes({ app, options, requireWebSession, sendError }: CapabilityRouteContext): void {
  app.post('/api/v1/problems', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const input = CreateProblemSchema.safeParse(request.body);
    if (!input.success) return sendError(reply, 400, 'PROBLEM_REQUEST_INVALID');
    try {
      const problem = options.capabilityCommands.createProblem('WORKSHOP', input.data);
      return reply.code(201).send(problem);
    } catch (error) {
      if (error instanceof Error && error.message === 'PROBLEM_REQUEST_CONFLICT') return sendError(reply, 409, error.message);
      if (error instanceof Error && ['PROBLEM_SOURCE_DUPLICATE', 'PROBLEM_SOURCE_UNAVAILABLE', 'PROBLEM_GOAL_STALE'].includes(error.message))
        return sendError(reply, 422, error.message);
      throw error;
    }
  });

  app.get('/api/v1/problems', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const input = listQuery.safeParse(request.query);
    if (!input.success) return sendError(reply, 400, 'PROBLEM_PAGE_INVALID');
    let cursor: z.infer<typeof cursorValue> | null = null;
    if (input.data.cursor !== undefined) {
      try {
        const bytes = Buffer.from(input.data.cursor, 'base64url');
        if (bytes.toString('base64url') !== input.data.cursor || bytes.length > 384) throw new Error('invalid');
        cursor = cursorValue.parse(JSON.parse(bytes.toString('utf8')));
      } catch {
        return sendError(reply, 400, 'PROBLEM_CURSOR_INVALID');
      }
    }
    const limit = input.data.limit ?? 20;
    const rows = options.capabilityCommands.listProblems(cursor, limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const nextCursor =
      rows.length > limit && last !== undefined
        ? Buffer.from(JSON.stringify({ updatedAtMs: last.updatedAtMs, problemId: last.problemId }), 'utf8').toString('base64url')
        : null;
    return { items, nextCursor };
  });

  app.get('/api/v1/problems/:id', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = problemParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'PROBLEM_ID_INVALID');
    return options.capabilityCommands.readProblem(params.data.id) ?? sendError(reply, 404, 'PROBLEM_NOT_FOUND');
  });

  app.post('/api/v1/capability-executions', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const input = AcceptCapabilityTaskSchema.safeParse(request.body);
    if (!input.success) return sendError(reply, 400, 'CAPABILITY_TASK_INVALID');
    try {
      return reply.code(202).send(options.capabilityCommands.acceptTask('WORKSHOP', input.data));
    } catch (error) {
      if (
        error instanceof Error &&
        ['CAPABILITY_TASK_REQUEST_CONFLICT', 'CAPABILITY_PROBLEM_BUSY', 'CAPABILITY_PROBLEM_REVISION_CONFLICT'].includes(error.message)
      )
        return sendError(reply, 409, error.message);
      if (
        error instanceof Error &&
        [
          'CAPABILITY_PROBLEM_UNAVAILABLE',
          'CAPABILITY_INPUT_DUPLICATE',
          'CAPABILITY_INPUT_NOT_SELECTED',
          'CAPABILITY_INPUT_STALE',
          'CAPABILITY_METHOD_UNAVAILABLE',
          'CAPABILITY_METHOD_LINEAGE_CAPACITY',
        ].includes(error.message)
      )
        return sendError(reply, 422, error.message);
      throw error;
    }
  });

  app.get('/api/v1/capability-executions/:id', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = executionParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'CAPABILITY_EXECUTION_ID_INVALID');
    return options.capabilityCommands.readStatus('WORKSHOP', params.data.id) ?? sendError(reply, 404, 'CAPABILITY_EXECUTION_NOT_FOUND');
  });

  app.post('/api/v1/capability-executions/:id/cancel', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = executionParams.safeParse(request.params);
    const input = cancelSchema.safeParse(request.body);
    if (!params.success || !input.success) return sendError(reply, 400, 'CAPABILITY_CANCEL_INVALID');
    try {
      return (
        options.capabilityCommands.cancelTask('WORKSHOP', params.data.id, input.data.expectedRevision) ??
        sendError(reply, 404, 'CAPABILITY_EXECUTION_NOT_FOUND')
      );
    } catch (error) {
      if (error instanceof Error && ['CAPABILITY_EXECUTION_REVISION_CONFLICT', 'CAPABILITY_EXECUTION_TERMINAL'].includes(error.message))
        return sendError(reply, 409, error.message);
      throw error;
    }
  });
  app.post('/api/v1/capability-executions/:id/continue', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = executionParams.safeParse(request.params);
    const input = ContinueCapabilityTaskSchema.safeParse(request.body);
    if (!params.success || !input.success) return sendError(reply, 400, 'CAPABILITY_CONTINUATION_INVALID');
    try {
      return options.capabilityCommands.continueTask('WORKSHOP', params.data.id, input.data) ?? sendError(reply, 404, 'CAPABILITY_EXECUTION_NOT_FOUND');
    } catch (error) {
      if (
        error instanceof Error &&
        ['CAPABILITY_CONTINUATION_CONFLICT', 'CAPABILITY_PROBLEM_REVISION_CONFLICT', 'CAPABILITY_ANSWER_REQUEST_CONFLICT'].includes(error.message)
      )
        return sendError(reply, 409, error.message);
      if (error instanceof Error && ['CAPABILITY_CONTINUATION_INVALIDATED', 'CAPABILITY_ANSWER_SOURCE_UNAVAILABLE'].includes(error.message))
        return sendError(reply, 422, error.message);
      throw error;
    }
  });

  app.post('/api/v1/problems/:id/outcomes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = problemParams.safeParse(request.params);
    const input = ReportProblemOutcomeSchema.safeParse(request.body);
    if (!params.success || !input.success) return sendError(reply, 400, 'CAPABILITY_OUTCOME_INVALID');
    try {
      return options.capabilityCommands.reportOutcome('WORKSHOP', params.data.id, input.data);
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'CAPABILITY_OUTCOME_REQUEST_CONFLICT',
          'CAPABILITY_OUTCOME_BINDING_INVALID',
          'CAPABILITY_PROBLEM_REVISION_CONFLICT',
          'CAPABILITY_ANSWER_REQUEST_CONFLICT',
        ].includes(error.message)
      )
        return sendError(reply, 409, error.message);
      if (error instanceof Error && error.message === 'CAPABILITY_ANSWER_SOURCE_UNAVAILABLE') return sendError(reply, 422, error.message);
      throw error;
    }
  });
}
