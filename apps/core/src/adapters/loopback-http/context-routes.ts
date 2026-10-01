import { z } from 'zod';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../../modules/cognition/cognition-model-port.js';
import {
  ContextPackExplanationResponseSchema,
  ContextRenderReceiptCommandSchema,
  ContextRenderReceiptResponseSchema,
  EvidenceAnswerQualificationCommandSchema,
  EvidenceAnswerQualificationStatusResponseSchema,
} from './contracts/context.js';
import type { VerticalRouteContext } from './route-context.js';

type ContextRouteContext = VerticalRouteContext<'context', 'requireWebSession' | 'requestSignal'>;

export function registerContextRoutes(context: ContextRouteContext): void {
  const { app, options, requireWebSession, requestSignal, sendError } = context;

  app.get('/api/v1/context-packs/:packId/explanation', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ packId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({ cognitionId: z.string().min(1).optional() })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'CONTEXT_EXPLANATION_QUERY_INVALID');
    }
    const explanation = options.context.explain({
      packId: params.data.packId,
      cognitionId: query.data.cognitionId,
    });
    if (explanation === null) return sendError(reply, 404, 'CONTEXT_EXPLANATION_NOT_FOUND');
    const decisionResponse = (decision: (typeof explanation.decisions)[number]) => ({
      cognitionId: decision.cognitionId,
      cognitiveRevisionId: decision.revisionId,
      outcome: decision.outcome,
      reasonCodes: decision.reasonCodes,
      delivery: decision.delivery ?? null,
      item:
        decision.item === null
          ? null
          : {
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
    });
    return ContextPackExplanationResponseSchema.parse({
      packId: explanation.packId,
      packIdentity: explanation.packIdentity,
      consumerKind: explanation.consumerKind,
      commandId: explanation.commandId,
      problemId: explanation.problemId,
      executionId: explanation.executionId,
      runId: explanation.runId,
      nativeTurnId: explanation.nativeTurnId,
      evaluatedAtMs: explanation.evaluatedAtMs,
      status: explanation.status,
      truncated: explanation.truncated,
      retrievalTrace: explanation.retrievalTrace,
      evidenceAnswer: explanation.evidenceAnswer,
      selectedDecision: explanation.selectedDecision === null ? null : decisionResponse(explanation.selectedDecision),
      decisions: explanation.decisions.map(decisionResponse),
      ...(explanation.decisionSupport === undefined ? {} : { decisionSupport: explanation.decisionSupport }),
    });
  });

  app.post('/api/v1/context-packs/:packId/render-receipt', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ packId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const body = ContextRenderReceiptCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'CONTEXT_RENDER_RECEIPT_INVALID');
    const state = options.context.recordDecisionRender({ packId: params.data.packId, ...body.data });
    return state === 'NOT_CURRENT' ? sendError(reply, 409, 'CONTEXT_RENDER_TARGET_NOT_CURRENT') : ContextRenderReceiptResponseSchema.parse({ state });
  });

  app.get('/api/v1/evidence-answer/qualification', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return EvidenceAnswerQualificationStatusResponseSchema.parse(options.context.evidenceAnswerQualificationStatus());
  });

  app.post('/api/v1/evidence-answer/qualification', async (request, reply) => {
    const parsed = EvidenceAnswerQualificationCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVIDENCE_ANSWER_QUALIFICATION_COMMAND_INVALID');
    try {
      const status = await options.context.qualifyEvidenceAnswer({
        ...parsed.data,
        signal: requestSignal(request),
      });
      return EvidenceAnswerQualificationStatusResponseSchema.parse(status);
    } catch (error) {
      if (error instanceof CognitionModelCallAborted) return sendError(reply, 409, error.code);
      if (error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure) {
        return sendError(reply, 502, error.code);
      }
      throw error;
    }
  });
}
