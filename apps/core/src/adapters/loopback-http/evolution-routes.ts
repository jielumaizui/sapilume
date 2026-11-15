import { z } from 'zod';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { EvolutionCommandConflict, ModelRouteBusy } from '../../modules/evolution/evolution.js';
import { EvolutionInputUnavailable } from '../../modules/evolution/evolution-comparison.js';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../../modules/cognition/cognition-model-port.js';
import {
  EvolutionAcceptabilityCommandSchema,
  EvolutionActivateCommandSchema,
  EvolutionConfigureCommandSchema,
  EvolutionEvaluationDetailResponseSchema,
  EvolutionEvaluationListResponseSchema,
  EvolutionEvaluationCancelCommandSchema,
  EvolutionEvaluationCancelResponseSchema,
  EvolutionEvaluationCreateCommandSchema,
  EvolutionEvaluationCreateResponseSchema,
  EvolutionDecisionHoldoutCommandSchema,
  EvolutionDecisionHoldoutResponseSchema,
  EvolutionDecisionAutoActivateCommandSchema,
  EvolutionDecisionAutoActivateResponseSchema,
  EvolutionGrantCommandSchema,
  EvolutionJudgmentCommandSchema,
  EvolutionNudgeAckCommandSchema,
  EvolutionNudgeAckResponseSchema,
  EvolutionNudgeFeedbackCommandSchema,
  EvolutionNudgeFeedbackResponseSchema,
  EvolutionNudgeLimitCommandSchema,
  EvolutionNudgeLimitResponseSchema,
  EvolutionOverviewResponseSchema,
  EvolutionRollbackCommandSchema,
  EvolutionRollbackResponseSchema,
  EvolutionResumeCommandSchema,
  EvolutionResumeResponseSchema,
  EvolutionQualifySuspendedQaCommandSchema,
  EvolutionQualifySuspendedQaResponseSchema,
  EvolutionShadowStartCommandSchema,
  EvolutionShadowCancelCommandSchema,
  EvolutionRequalifyCommandSchema,
  EvolutionRequalifyResponseSchema,
} from './contracts/evolution.js';
import { DecisionSupportEnvelopeConflict } from '../../modules/user-control/decision-support-envelope.js';
import type { VerticalRouteContext } from './route-context.js';

type EvolutionRouteContext = VerticalRouteContext<'evolution' | 'dataLifecycle' | 'userControl' | 'sourceEvidence', 'requireWebSession' | 'requestSignal'>;

const EvolutionEvaluationParamsSchema = z.object({ evaluationId: z.string().uuid() });
const EvolutionEvaluationDetailQuerySchema = z.object({ afterOrdinal: z.coerce.number().int().min(-1).max(99).default(-1) }).strict();

const EvolutionEvaluationListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(25),
    afterCreatedAtMs: z.coerce.number().int().nonnegative().optional(),
    afterEvaluationId: z.string().uuid().optional(),
    history: z.literal('true').optional(),
  })
  .strict()
  .refine((query) => (query.afterCreatedAtMs === undefined) === (query.afterEvaluationId === undefined));

export function registerEvolutionRoutes({ app, options, requireWebSession, requestSignal, sendError }: EvolutionRouteContext): void {
  app.get('/api/v1/evolution', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return EvolutionOverviewResponseSchema.parse(options.evolution.overview());
  });

  app.post('/api/v1/evolution/configure', async (request, reply) => {
    const parsed = EvolutionConfigureCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_COMMAND_INVALID');
    try {
      options.evolution.configure(parsed.data);
      return EvolutionOverviewResponseSchema.parse(options.evolution.overview());
    } catch (error) {
      if (
        error instanceof EvolutionCommandConflict ||
        (error instanceof Error && (error.message === 'EVOLUTION_REVISION_CONFLICT' || error.message === 'EVOLUTION_COMMAND_CAPACITY'))
      ) {
        return sendError(reply, 409, 'EVOLUTION_COMMAND_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/grants', async (request, reply) => {
    const parsed = EvolutionGrantCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_GRANT_INVALID');
    const programme = options.evolution.summary();
    if (programme.programmeId !== parsed.data.programmeId) return sendError(reply, 409, 'EVOLUTION_PROGRAMME_CHANGED');
    if (options.userControl.getAgentConnection(parsed.data.agentRegistrationId) === null) {
      return sendError(reply, 404, 'AGENT_REGISTRATION_UNKNOWN');
    }
    if (parsed.data.sourceScope.mode === 'EXACT') {
      const source = options.sourceEvidence.inspectSource(parsed.data.sourceScope.sourceId, { limit: 1 });
      if (source?.source.userId !== options.userControl.getState().userId || source.source.lifecycleState !== 'ACTIVE') {
        return sendError(reply, 404, 'SOURCE_UNKNOWN');
      }
    }
    const grant = options.dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId: options.userControl.getState().userId,
      scope: exactDataUseScope({
        operation: parsed.data.programmeId,
        agent: parsed.data.agentRegistrationId,
        ...(parsed.data.sourceScope.mode === 'EXACT' ? { source: parsed.data.sourceScope.sourceId } : {}),
      }),
    });
    return { permissionId: grant.permissionId, generation: grant.generation };
  });

  app.get('/api/v1/evolution/evaluations', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = EvolutionEvaluationListQuerySchema.safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_PAGE_INVALID');
    const after =
      parsed.data.afterCreatedAtMs === undefined
        ? null
        : {
            createdAtMs: parsed.data.afterCreatedAtMs,
            evaluationId: parsed.data.afterEvaluationId!,
          };
    const page = options.evolution.listEvaluations(after, parsed.data.limit + 1, parsed.data.history === 'true');
    const items = page.slice(0, parsed.data.limit);
    const last = page.length > parsed.data.limit ? items[items.length - 1]! : null;
    return EvolutionEvaluationListResponseSchema.parse({
      items,
      nextCursor: last === null ? null : { createdAtMs: last.createdAtMs, evaluationId: last.evaluationId },
    });
  });

  app.post('/api/v1/evolution/evaluations', async (request, reply) => {
    const parsed = EvolutionEvaluationCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_EVALUATION_CREATE_INVALID');
    try {
      const result = EvolutionEvaluationCreateResponseSchema.parse(
        'component' in parsed.data && parsed.data.component === 'SAPILUME_LLM_ROUTE_V1'
          ? options.evolution.createModelRouteEvaluation(parsed.data)
          : parsed.data.intent === 'NEW_CANDIDATE' && parsed.data.component === 'COGNITION_GUIDANCE_V1'
            ? options.evolution.createCognitionGuidanceEvaluation(parsed.data)
            : parsed.data.intent === 'NEW_CANDIDATE' && parsed.data.component === 'COGNITION_RETRY_BUDGET_V1'
              ? options.evolution.createCognitionRetryEvaluation(parsed.data)
              : parsed.data.intent === 'NEW_CANDIDATE' && parsed.data.component === 'IMPROVEMENT_NUDGE_V1'
                ? options.evolution.createNudgeEvaluation(parsed.data)
                : parsed.data.intent === 'NEW_CANDIDATE' && parsed.data.component === 'DECISION_SUPPORT_DELIVERY_V1'
                  ? options.evolution.createDecisionSupportEvaluation(parsed.data)
                  : options.evolution.createContextEvaluation(parsed.data),
      );
      if (result.workId !== null) reply.code(202);
      return result;
    } catch (error) {
      if (error instanceof EvolutionInputUnavailable) return sendError(reply, 422, error.code);
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_COMMAND_CAPACITY'))
        return sendError(reply, 409, 'EVOLUTION_EVALUATION_CREATE_CONFLICT');
      throw error;
    }
  });

  app.post('/api/v1/evolution/evaluations/:evaluationId/decision-holdout', async (request, reply) => {
    const params = EvolutionEvaluationParamsSchema.safeParse(request.params);
    const parsed = EvolutionDecisionHoldoutCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'EVOLUTION_DECISION_HOLDOUT_INVALID');
    try {
      return EvolutionDecisionHoldoutResponseSchema.parse(
        options.evolution.evaluateDecisionSupportHoldout({
          commandId: parsed.data.commandId,
          evaluationId: params.data.evaluationId,
        }),
      );
    } catch (error) {
      if (error instanceof EvolutionCommandConflict) return sendError(reply, 409, 'EVOLUTION_DECISION_HOLDOUT_CONFLICT');
      throw error;
    }
  });

  app.post('/api/v1/evolution/decision-auto-activate', async (request, reply) => {
    const parsed = EvolutionDecisionAutoActivateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_DECISION_ACTIVATION_INVALID');
    try {
      return EvolutionDecisionAutoActivateResponseSchema.parse(options.evolution.activateDecisionSupportAutomatically(parsed.data));
    } catch (error) {
      if (
        error instanceof EvolutionCommandConflict ||
        error instanceof DecisionSupportEnvelopeConflict ||
        (error instanceof Error && error.message === 'EVOLUTION_POLICY_CONFLICT')
      )
        return sendError(reply, 409, 'EVOLUTION_DECISION_ACTIVATION_CONFLICT');
      throw error;
    }
  });

  app.get('/api/v1/evolution/evaluations/:evaluationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = EvolutionEvaluationParamsSchema.safeParse(request.params);
    const query = EvolutionEvaluationDetailQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'EVOLUTION_DETAIL_INVALID');
    const detail = options.evolution.evaluationDetail(params.data.evaluationId, query.data.afterOrdinal);
    if (detail === null) return sendError(reply, 404, 'EVOLUTION_EVALUATION_UNKNOWN');
    return EvolutionEvaluationDetailResponseSchema.parse(detail);
  });

  app.post('/api/v1/evolution/evaluations/:evaluationId/cancel', async (request, reply) => {
    const params = EvolutionEvaluationParamsSchema.safeParse(request.params);
    const parsed = EvolutionEvaluationCancelCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'EVOLUTION_EVALUATION_CANCEL_INVALID');
    try {
      return EvolutionEvaluationCancelResponseSchema.parse(
        options.evolution.cancelEvaluation({
          ...parsed.data,
          evaluationId: params.data.evaluationId,
        }),
      );
    } catch (error) {
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_COMMAND_CAPACITY'))
        return sendError(reply, 409, 'EVOLUTION_EVALUATION_CANCEL_CONFLICT');
      throw error;
    }
  });

  app.post('/api/v1/evolution/judgments', async (request, reply) => {
    const parsed = EvolutionJudgmentCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_JUDGMENT_INVALID');
    try {
      return options.evolution.recordPairedJudgment({
        userId: options.userControl.getState().userId,
        ...parsed.data,
      });
    } catch (error) {
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_EVALUATION_CONFLICT')) {
        return sendError(reply, 409, 'EVOLUTION_JUDGMENT_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/acceptability', async (request, reply) => {
    const parsed = EvolutionAcceptabilityCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_JUDGMENT_INVALID');
    try {
      return options.evolution.recordAcceptabilityJudgment({
        userId: options.userControl.getState().userId,
        ...parsed.data,
      });
    } catch (error) {
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_EVALUATION_CONFLICT')) {
        return sendError(reply, 409, 'EVOLUTION_JUDGMENT_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/shadow', async (request, reply) => {
    const parsed = EvolutionShadowStartCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_SHADOW_INVALID');
    try {
      return options.evolution.startShadow(parsed.data);
    } catch (error) {
      if (error instanceof Error && error.message === 'EVOLUTION_EVALUATION_CAPACITY') return sendError(reply, 409, error.message);
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_COMMAND_CAPACITY')) {
        return sendError(reply, 409, 'EVOLUTION_SHADOW_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/shadow/:id/cancel', async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const parsed = EvolutionShadowCancelCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success || params.data.id !== parsed.data.shadowId) {
      return sendError(reply, 400, 'EVOLUTION_SHADOW_INVALID');
    }
    try {
      return options.evolution.cancelShadow(parsed.data);
    } catch (error) {
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_COMMAND_CAPACITY')) {
        return sendError(reply, 409, 'EVOLUTION_SHADOW_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/requalify', async (request, reply) => {
    const parsed = EvolutionRequalifyCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_REQUALIFY_INVALID');
    try {
      return EvolutionRequalifyResponseSchema.parse(options.evolution.requalifySuspendedContext(parsed.data));
    } catch (error) {
      if (error instanceof Error && error.message === 'EVOLUTION_EVALUATION_CAPACITY') return sendError(reply, 409, error.message);
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_COMMAND_CAPACITY')) {
        return sendError(reply, 409, 'EVOLUTION_REQUALIFY_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/activate', async (request, reply) => {
    const parsed = EvolutionActivateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_ACTIVATION_INVALID');
    try {
      return options.evolution.activateContext(parsed.data);
    } catch (error) {
      if (error instanceof ModelRouteBusy) return reply.code(409).send({ code: 'MODEL_ROUTE_BUSY', operations: error.operations });
      if (error instanceof Error && error.message === 'BEHAVIOR_APPROVAL_CAPACITY') return sendError(reply, 409, error.message);
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_POLICY_CONFLICT')) {
        return sendError(reply, 409, 'EVOLUTION_ACTIVATION_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/policies/rollback', async (request, reply) => {
    const parsed = EvolutionRollbackCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_ROLLBACK_INVALID');
    try {
      return EvolutionRollbackResponseSchema.parse(options.evolution.rollbackContext(parsed.data));
    } catch (error) {
      if (
        error instanceof EvolutionCommandConflict ||
        (error instanceof Error && (error.message === 'EVOLUTION_POLICY_CONFLICT' || error.message === 'EVOLUTION_EVALUATION_CONFLICT'))
      ) {
        return sendError(reply, 409, 'EVOLUTION_ROLLBACK_CONFLICT');
      }
      throw error;
    }
  });

  app.post('/api/v1/evolution/policies/resume', async (request, reply) => {
    const parsed = EvolutionResumeCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_RESUME_INVALID');
    try {
      return EvolutionResumeResponseSchema.parse(options.evolution.resumeContext(parsed.data));
    } catch (error) {
      if (error instanceof Error && error.message === 'BEHAVIOR_APPROVAL_CAPACITY') return sendError(reply, 409, error.message);
      if (error instanceof EvolutionCommandConflict || (error instanceof Error && error.message === 'EVOLUTION_COMMAND_CAPACITY'))
        return sendError(reply, 409, 'EVOLUTION_RESUME_CONFLICT');
      throw error;
    }
  });

  app.post('/api/v1/evolution/policies/qualify-qa', async (request, reply) => {
    const parsed = EvolutionQualifySuspendedQaCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_QA_QUALIFICATION_INVALID');
    try {
      return EvolutionQualifySuspendedQaResponseSchema.parse(
        await options.evolution.qualifySuspendedContextQa({ ...parsed.data, signal: requestSignal(request) }),
      );
    } catch (error) {
      if (error instanceof EvolutionCommandConflict || error instanceof CognitionModelCallAborted)
        return sendError(reply, 409, 'EVOLUTION_QA_QUALIFICATION_CONFLICT');
      if (error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure) return sendError(reply, 502, error.code);
      throw error;
    }
  });

  app.post('/api/v1/evolution/nudges/limit', async (request, reply) => {
    const parsed = EvolutionNudgeLimitCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_NUDGE_LIMIT_INVALID');
    try {
      return EvolutionNudgeLimitResponseSchema.parse({ revision: options.evolution.configureNudgeLimit(parsed.data) });
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflict) return sendError(reply, 409, 'EVOLUTION_NUDGE_LIMIT_CONFLICT');
      throw error;
    }
  });

  app.post('/api/v1/evolution/nudges/presented', async (request, reply) => {
    const parsed = EvolutionNudgeAckCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_NUDGE_INVALID');
    try {
      return EvolutionNudgeAckResponseSchema.parse(options.evolution.acknowledgeNudge(parsed.data));
    } catch (error) {
      if (error instanceof EvolutionCommandConflict) return sendError(reply, 409, 'EVOLUTION_NUDGE_CONFLICT');
      throw error;
    }
  });

  app.post('/api/v1/evolution/nudges/feedback', async (request, reply) => {
    const parsed = EvolutionNudgeFeedbackCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EVOLUTION_NUDGE_FEEDBACK_INVALID');
    try {
      return EvolutionNudgeFeedbackResponseSchema.parse(options.evolution.recordNudgeFeedback(parsed.data));
    } catch (error) {
      if (error instanceof EvolutionCommandConflict) return sendError(reply, 409, 'EVOLUTION_NUDGE_FEEDBACK_CONFLICT');
      throw error;
    }
  });
}
