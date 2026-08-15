import { z } from 'zod';
import { ContextPackExplanationResponseSchema } from './contracts/context.js';
import type { VerticalRouteContext } from './route-context.js';

type ContextRouteContext = VerticalRouteContext<'context', 'requireWebSession'>;

export function registerContextRoutes(context: ContextRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.get('/api/v1/context-packs/:packId/explanation', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ packId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ cognitionId: z.string().min(1).optional() }).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'CONTEXT_EXPLANATION_QUERY_INVALID');
    }
    const explanation = options.context.explain({
      packId: params.data.packId,
      cognitionId: query.data.cognitionId,
    });
    if (explanation === null) return sendError(reply, 404, 'CONTEXT_EXPLANATION_NOT_FOUND');
    return ContextPackExplanationResponseSchema.parse({
      packId: explanation.packId,
      packIdentity: explanation.packIdentity,
      runId: explanation.runId,
      nativeTurnId: explanation.nativeTurnId,
      evaluatedAtMs: explanation.evaluatedAtMs,
      status: explanation.status,
      truncated: explanation.truncated,
      retrievalTrace: explanation.retrievalTrace,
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
          applicabilitySummary: decision.item.applicabilitySummary,
          allowedInfluence: [...decision.item.allowedInfluence],
          temporalSummary: decision.item.temporalSummary,
          uncertainty: decision.item.uncertainty,
          provenanceHealth: decision.item.provenanceHealth,
          evidenceState: decision.item.evidenceState,
          evidenceSpans: decision.item.evidenceSpans,
        },
      })),
    });
  });
}
