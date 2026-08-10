import { z } from 'zod';
import { ContextPackExplanationResponseSchema } from './contracts/context.js';
import type { VerticalRouteContext } from './route-context.js';

type ContextRouteContext = VerticalRouteContext<'context', 'requireWebSession' | 'requireProject'>;

export function registerContextRoutes(context: ContextRouteContext): void {
  const { app, options, requireWebSession, requireProject, sendError } = context;

  app.get('/api/v1/context-packs/:packId/explanation', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ packId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({
      projectId: z.string().min(1),
      cognitionId: z.string().min(1).optional(),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'CONTEXT_EXPLANATION_QUERY_INVALID');
    }
    if (!requireProject(query.data.projectId, reply)) return;
    const explanation = options.context.explain({
      packId: params.data.packId,
      projectId: query.data.projectId,
      cognitionId: query.data.cognitionId,
    });
    if (explanation === null) return sendError(reply, 404, 'CONTEXT_EXPLANATION_NOT_FOUND');
    return ContextPackExplanationResponseSchema.parse({
      packId: explanation.packId,
      packIdentity: explanation.packIdentity,
      runId: explanation.runId,
      nativeTurnId: explanation.nativeTurnId,
      projectId: explanation.projectId,
      evaluatedAtMs: explanation.evaluatedAtMs,
      status: explanation.status,
      truncated: explanation.truncated,
      decisions: explanation.decisions.map((decision) => ({
        cognitionId: decision.cognitionId,
        cognitiveRevisionId: decision.revisionId,
        outcome: decision.outcome,
        reasonCodes: decision.reasonCodes,
        item: decision.item === null ? null : {
          cognitionId: decision.item.cognitionId,
          cognitiveRevisionId: decision.item.revisionId,
          statement: decision.item.statement,
          type: decision.item.type,
          effectiveScope: decision.item.effectiveScope,
          allowedInfluence: [...decision.item.allowedInfluence],
        },
      })),
    });
  });

}
