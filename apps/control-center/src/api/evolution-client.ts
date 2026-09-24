import {
  type EvolutionAcceptabilityCommand,
  type EvolutionActivateCommand,
  EvolutionActivateResponseSchema,
  type EvolutionConfigureCommand,
  type EvolutionEvaluationDetailResponse,
  EvolutionEvaluationDetailResponseSchema,
  type EvolutionEvaluationListResponse,
  EvolutionEvaluationListResponseSchema,
  type EvolutionEvaluationCancelCommand,
  EvolutionEvaluationCancelResponseSchema,
  type EvolutionEvaluationCreateCommand,
  EvolutionEvaluationCreateResponseSchema,
  type EvolutionDecisionHoldoutCommand,
  EvolutionDecisionHoldoutResponseSchema,
  type EvolutionDecisionAutoActivateCommand,
  EvolutionDecisionAutoActivateResponseSchema,
  type EvolutionGrantCommand,
  EvolutionGrantResponseSchema,
  type EvolutionJudgmentCommand,
  type EvolutionNudgeAckCommand,
  EvolutionNudgeAckResponseSchema,
  type EvolutionNudgeFeedbackCommand,
  EvolutionNudgeFeedbackResponseSchema,
  type EvolutionNudgeLimitCommand,
  EvolutionNudgeLimitResponseSchema,
  EvolutionJudgmentResponseSchema,
  type EvolutionOverviewResponse,
  EvolutionOverviewResponseSchema,
  type EvolutionRollbackCommand,
  EvolutionRollbackResponseSchema,
  type EvolutionResumeCommand,
  EvolutionResumeResponseSchema,
  type EvolutionQualifySuspendedQaCommand,
  EvolutionQualifySuspendedQaResponseSchema,
  type EvolutionShadowStartCommand,
  type EvolutionShadowCancelCommand,
  EvolutionShadowStartResponseSchema,
  EvolutionShadowCancelResponseSchema,
  type EvolutionRequalifyCommand,
  EvolutionRequalifyResponseSchema,
} from '@sapilume/core/control-center/evolution-contract';
import { type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export class EvolutionClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  overview(signal?: AbortSignal): Promise<EvolutionOverviewResponse> {
    return this.transport.read(EvolutionOverviewResponseSchema, '/api/v1/evolution', undefined, signal);
  }

  listEvaluations(cursor?: EvolutionEvaluationListResponse['nextCursor'], signal?: AbortSignal, historyOnly = false): Promise<EvolutionEvaluationListResponse> {
    return this.transport.read(
      EvolutionEvaluationListResponseSchema,
      '/api/v1/evolution/evaluations',
      queryOf({ limit: 25, afterCreatedAtMs: cursor?.createdAtMs, afterEvaluationId: cursor?.evaluationId, history: historyOnly ? 'true' : undefined }),
      signal,
    );
  }

  evaluationDetail(evaluationId: string, afterOrdinal = -1, signal?: AbortSignal): Promise<EvolutionEvaluationDetailResponse> {
    return this.transport.read(
      EvolutionEvaluationDetailResponseSchema,
      `/api/v1/evolution/evaluations/${encodeURIComponent(evaluationId)}`,
      queryOf({ afterOrdinal }),
      signal,
    );
  }

  cancelEvaluation(evaluationId: string, input: EvolutionEvaluationCancelCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionEvaluationCancelResponseSchema.parse(
        await this.transport.command(`/api/v1/evolution/evaluations/${encodeURIComponent(evaluationId)}/cancel`, input),
      ),
    );
  }

  createEvaluation(input: EvolutionEvaluationCreateCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionEvaluationCreateResponseSchema.parse(await this.transport.command('/api/v1/evolution/evaluations', input)),
    );
  }

  evaluateDecisionHoldout(evaluationId: string, input: EvolutionDecisionHoldoutCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionDecisionHoldoutResponseSchema.parse(
        await this.transport.command(`/api/v1/evolution/evaluations/${encodeURIComponent(evaluationId)}/decision-holdout`, input),
      ),
    );
  }

  activateDecisionAutomatically(input: EvolutionDecisionAutoActivateCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionDecisionAutoActivateResponseSchema.parse(await this.transport.command('/api/v1/evolution/decision-auto-activate', input)),
    );
  }

  configure(input: EvolutionConfigureCommand): Promise<EvolutionOverviewResponse> {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionOverviewResponseSchema.parse(await this.transport.command('/api/v1/evolution/configure', input)),
    );
  }

  grant(input: EvolutionGrantCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionGrantResponseSchema.parse(await this.transport.command('/api/v1/evolution/grants', input)),
    );
  }

  judge(input: EvolutionJudgmentCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionJudgmentResponseSchema.parse(await this.transport.command('/api/v1/evolution/judgments', input)),
    );
  }

  judgeAcceptability(input: EvolutionAcceptabilityCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionJudgmentResponseSchema.parse(await this.transport.command('/api/v1/evolution/acceptability', input)),
    );
  }

  startShadow(input: EvolutionShadowStartCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionShadowStartResponseSchema.parse(await this.transport.command('/api/v1/evolution/shadow', input)),
    );
  }

  cancelShadow(input: EvolutionShadowCancelCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionShadowCancelResponseSchema.parse(await this.transport.command(`/api/v1/evolution/shadow/${encodeURIComponent(input.shadowId)}/cancel`, input)),
    );
  }

  requalify(input: EvolutionRequalifyCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionRequalifyResponseSchema.parse(await this.transport.command('/api/v1/evolution/requalify', input)),
    );
  }

  activate(input: EvolutionActivateCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionActivateResponseSchema.parse(await this.transport.command('/api/v1/evolution/activate', input)),
    );
  }

  rollback(input: EvolutionRollbackCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionRollbackResponseSchema.parse(await this.transport.command('/api/v1/evolution/policies/rollback', input)),
    );
  }

  resume(input: EvolutionResumeCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionResumeResponseSchema.parse(await this.transport.command('/api/v1/evolution/policies/resume', input)),
    );
  }

  qualifySuspendedQa(input: EvolutionQualifySuspendedQaCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionQualifySuspendedQaResponseSchema.parse(await this.transport.command('/api/v1/evolution/policies/qualify-qa', input)),
    );
  }

  acknowledgeNudge(input: EvolutionNudgeAckCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionNudgeAckResponseSchema.parse(await this.transport.command('/api/v1/evolution/nudges/presented', input)),
    );
  }

  nudgeFeedback(input: EvolutionNudgeFeedbackCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionNudgeFeedbackResponseSchema.parse(await this.transport.command('/api/v1/evolution/nudges/feedback', input)),
    );
  }

  configureNudgeLimit(input: EvolutionNudgeLimitCommand) {
    return this.transport.enqueueCommand('evolution', async () =>
      EvolutionNudgeLimitResponseSchema.parse(await this.transport.command('/api/v1/evolution/nudges/limit', input)),
    );
  }
}

export const evolutionClient = new EvolutionClient();
