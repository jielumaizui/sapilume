import { z } from 'zod';
import { ExternalSearchProfileSaveCleanupFailed } from '../../application/external-search-profile-command.js';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import { decisionSupportEnvelopeApprovalText } from '../../application/decision-support-envelope-command.js';
import { DecisionSupportEnvelopeConflict } from '../../modules/user-control/decision-support-envelope.js';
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
  JudgmentReviewListSchema,
  JudgmentReviewFindingListSchema,
  JudgmentReviewOpportunitySchema,
  PrepareJudgmentReviewRequestSchema,
  ConfirmJudgmentReviewRenderRequestSchema,
  CaptureJudgmentReviewAnswerRequestSchema,
  ExternalSearchProfileResponseSchema,
  SaveExternalSearchProfileRequestSchema,
  RefreshExternalSearchAllowanceRequestSchema,
  ExternalSearchAuthorizationResponseSchema,
  ApproveExternalSearchAuthorizationRequestSchema,
  RevokeExternalSearchAuthorizationRequestSchema,
  ExternalSearchAuthorizationPreconditionsResponseSchema,
  CreateExternalEvidenceRequestRequestSchema,
  ConfirmAutomaticExternalEvidenceQueryRequestSchema,
  ExternalEvidenceRequestResponseSchema,
  JudgmentEvidenceProgressResponseSchema,
  StartExternalEvidenceSearchRequestSchema,
  ExternalEvidenceSearchOperationResponseSchema,
  ExternalEvidenceSearchResultsResponseSchema,
  DecisionSupportEnvelopeResponseSchema,
  DecisionSupportEnvelopeApprovalTextRequestSchema,
  DecisionSupportEnvelopeApprovalTextResponseSchema,
  ApproveDecisionSupportEnvelopeRequestSchema,
  RevokeDecisionSupportEnvelopeRequestSchema,
} from './contracts/judgment.js';
import type { VerticalRouteContext } from './route-context.js';

type JudgmentRouteContext = VerticalRouteContext<
  | 'judgmentStandards'
  | 'p5Settings'
  | 'decisionSupportEnvelope'
  | 'judgmentReviews'
  | 'judgmentReviewCommands'
  | 'externalSearchProfile'
  | 'externalSearchAuthorization'
  | 'externalEvidenceRequest'
  | 'externalEvidenceSearch'
  | 'transaction'
  | 'sessions',
  'requireWebSession' | 'webSessionToken'
>;

export function registerJudgmentRoutes(context: JudgmentRouteContext): void {
  const { app, options, requireWebSession, webSessionToken, sendError } = context;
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
      return options.transaction(() => {
        const before = options.p5Settings.read();
        const after = options.p5Settings.configure(parsed.data);
        if ((before.p5Enabled && !after.p5Enabled) || (before.proactiveReviewEnabled && !after.proactiveReviewEnabled)) {
          options.judgmentReviews.dismissUnanswered(Date.now());
        } else {
          if (!before.disabledReviewKinds.includes('CONTESTED') && after.disabledReviewKinds.includes('CONTESTED'))
            options.judgmentReviews.dismissKind('MATERIAL_CHALLENGE', Date.now());
          if (!before.disabledReviewKinds.includes('OUTCOME') && after.disabledReviewKinds.includes('OUTCOME'))
            options.judgmentReviews.dismissKind('TASK_OUTCOME', Date.now());
          if (!before.disabledReviewKinds.includes('TEMPORAL') && after.disabledReviewKinds.includes('TEMPORAL'))
            options.judgmentReviews.dismissKind('TEMPORAL', Date.now());
        }
        if ((before.p5Enabled && !after.p5Enabled) || (before.automaticSearchEnabled && !after.automaticSearchEnabled))
          options.externalEvidenceSearch.cancelQueued(after.p5Enabled ? 'AUTOMATIC_SEARCH_DISABLED' : 'P5_DISABLED');
        return P5SettingsResponseSchema.parse({ ...after, restoreEpoch: options.judgmentStandards.restoreEpoch() });
      });
    } catch (error) {
      return commandFailure(reply, error);
    }
  });

  app.get('/api/v1/p5/decision-support/envelope', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return DecisionSupportEnvelopeResponseSchema.parse(options.decisionSupportEnvelope.current());
  });

  app.post('/api/v1/p5/decision-support/envelope/approval-text', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = DecisionSupportEnvelopeApprovalTextRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DECISION_SUPPORT_ENVELOPE_INVALID');
    return DecisionSupportEnvelopeApprovalTextResponseSchema.parse({
      approvalText: decisionSupportEnvelopeApprovalText(parsed.data.scope, parsed.data.locale),
    });
  });

  app.post('/api/v1/p5/decision-support/envelope', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = ApproveDecisionSupportEnvelopeRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DECISION_SUPPORT_ENVELOPE_INVALID');
    try {
      return DecisionSupportEnvelopeResponseSchema.parse(options.decisionSupportEnvelope.approve(parsed.data));
    } catch (error) {
      if (error instanceof DecisionSupportEnvelopeConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/p5/decision-support/envelope/revoke', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = RevokeDecisionSupportEnvelopeRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DECISION_SUPPORT_ENVELOPE_INVALID');
    try {
      return DecisionSupportEnvelopeResponseSchema.parse(options.decisionSupportEnvelope.revoke(parsed.data.expectedGeneration));
    } catch (error) {
      if (error instanceof DecisionSupportEnvelopeConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/p5/external-search/profile', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ExternalSearchProfileResponseSchema.parse(options.externalSearchProfile.read());
  });

  app.post('/api/v1/p5/external-search/profile', async (request, reply) => {
    const parsed = SaveExternalSearchProfileRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_PROFILE_INVALID');
    try {
      return ExternalSearchProfileResponseSchema.parse(await options.externalSearchProfile.save(parsed.data));
    } catch (error) {
      if (error instanceof ExternalSearchProfileSaveCleanupFailed) return sendError(reply, 500, error.code, { profileSaved: false, cleanup: error.cleanup });
      if (error instanceof Error && ['EXTERNAL_SEARCH_PROFILE_STALE', 'EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED'].includes(error.message))
        return sendError(reply, 409, error.message);
      return sendError(reply, 400, 'EXTERNAL_SEARCH_PROFILE_SAVE_FAILED');
    }
  });

  app.post('/api/v1/p5/external-search/profile/allowance/refresh', async (request, reply) => {
    const parsed = RefreshExternalSearchAllowanceRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_ALLOWANCE_REFRESH_INVALID');
    try {
      return ExternalSearchProfileResponseSchema.parse(
        await options.externalSearchProfile.refreshAllowance(parsed.data.expectedGeneration, AbortSignal.timeout(45_000)),
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'EXTERNAL_SEARCH_PROFILE_STALE') return sendError(reply, 409, error.message);
      return sendError(reply, 400, 'EXTERNAL_SEARCH_ALLOWANCE_UNVERIFIED');
    }
  });

  app.get('/api/v1/p5/external-search/authorization', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ExternalSearchAuthorizationResponseSchema.parse(options.externalSearchAuthorization.read());
  });

  app.get('/api/v1/p5/external-search/authorization/preconditions', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ExternalSearchAuthorizationPreconditionsResponseSchema.parse(options.externalSearchAuthorization.preconditions());
  });

  app.post('/api/v1/p5/external-search/authorization', async (request, reply) => {
    const parsed = ApproveExternalSearchAuthorizationRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_AUTHORIZATION_INVALID');
    try {
      return ExternalSearchAuthorizationResponseSchema.parse(options.externalSearchAuthorization.approve(parsed.data));
    } catch (error) {
      if (error instanceof Error && /^EXTERNAL_SEARCH_/u.test(error.message)) return sendError(reply, 409, error.message);
      throw error;
    }
  });

  app.post('/api/v1/p5/external-search/authorization/revoke', async (request, reply) => {
    const parsed = RevokeExternalSearchAuthorizationRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_AUTHORIZATION_INVALID');
    try {
      return ExternalSearchAuthorizationResponseSchema.parse(options.externalSearchAuthorization.revoke(parsed.data.expectedGeneration));
    } catch (error) {
      if (error instanceof Error && /^EXTERNAL_SEARCH_/u.test(error.message)) return sendError(reply, 409, error.message);
      throw error;
    }
  });

  app.post('/api/v1/p5/external-search/requests', async (request, reply) => {
    const parsed = CreateExternalEvidenceRequestRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_EVIDENCE_REQUEST_INVALID');
    try {
      return ExternalEvidenceRequestResponseSchema.parse(options.externalEvidenceRequest.create(parsed.data));
    } catch (error) {
      if (error instanceof Error && error.message === 'QUERY_REDACTION_REQUIRED') return sendError(reply, 400, error.message);
      if (error instanceof Error && error.message === 'EXTERNAL_EVIDENCE_EXPLICIT_REQUEST_REQUIRED') return sendError(reply, 400, error.message);
      if (error instanceof Error && /^EXTERNAL_EVIDENCE_/u.test(error.message)) return sendError(reply, 409, error.message);
      throw error;
    }
  });

  app.post('/api/v1/p5/external-search/automatic-query-confirmations', async (request, reply) => {
    const parsed = ConfirmAutomaticExternalEvidenceQueryRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_EVIDENCE_REQUEST_INVALID');
    try {
      return ExternalEvidenceRequestResponseSchema.parse(options.externalEvidenceRequest.confirmAutomatic(parsed.data));
    } catch (error) {
      if (error instanceof Error && error.message === 'QUERY_REDACTION_REQUIRED') return sendError(reply, 400, error.message);
      if (error instanceof Error && /^EXTERNAL_EVIDENCE_/u.test(error.message)) return sendError(reply, 409, error.message);
      throw error;
    }
  });

  app.post('/api/v1/p5/external-search/operations', async (request, reply) => {
    const parsed = StartExternalEvidenceSearchRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_START_INVALID');
    try {
      return ExternalEvidenceSearchOperationResponseSchema.parse(options.externalEvidenceSearch.start(parsed.data));
    } catch (error) {
      if (error instanceof Error && /^EXTERNAL_SEARCH_/u.test(error.message)) return sendError(reply, 409, error.message);
      throw error;
    }
  });

  app.get('/api/v1/p5/external-search/plans/:planId/operation', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const params = z.object({ planId: z.string().uuid() }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_PLAN_INVALID');
    return ExternalEvidenceSearchOperationResponseSchema.nullable().parse(options.externalEvidenceSearch.readForPlan(params.data.planId));
  });

  app.get('/api/v1/p5/external-search/operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const params = z.object({ operationId: z.string().uuid() }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_OPERATION_INVALID');
    const operation = options.externalEvidenceSearch.read(params.data.operationId);
    return operation === null ? sendError(reply, 404, 'EXTERNAL_SEARCH_OPERATION_NOT_FOUND') : ExternalEvidenceSearchOperationResponseSchema.parse(operation);
  });

  app.get('/api/v1/p5/external-search/operations/:operationId/results', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const params = z.object({ operationId: z.string().uuid() }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'EXTERNAL_SEARCH_OPERATION_INVALID');
    const results = options.externalEvidenceSearch.results(params.data.operationId);
    return results === null ? sendError(reply, 404, 'EXTERNAL_SEARCH_OPERATION_NOT_FOUND') : ExternalEvidenceSearchResultsResponseSchema.parse(results);
  });

  app.get('/api/v1/cognition/judgment-standards/:cognitionId/external-evidence-plan', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const params = paramsSchema.safeParse(request.params);
    const query = z
      .object({ requirementOrdinal: z.coerce.number().int().min(0).max(7) })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'EXTERNAL_EVIDENCE_QUERY_INVALID');
    return ExternalEvidenceRequestResponseSchema.nullable().parse(
      options.externalEvidenceRequest.readCurrent(params.data.cognitionId, query.data.requirementOrdinal),
    );
  });

  app.get('/api/v1/cognition/judgment-standards/:cognitionId/external-evidence-checkpoints/:checkpointId/plan', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const params = z
      .object({ cognitionId: z.string().min(1).max(256), checkpointId: z.string().uuid() })
      .strict()
      .safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'EXTERNAL_EVIDENCE_QUERY_INVALID');
    return ExternalEvidenceRequestResponseSchema.nullable().parse(
      options.externalEvidenceRequest.readCheckpoint(params.data.cognitionId, params.data.checkpointId),
    );
  });

  app.get('/api/v1/cognition/judgment-standards/:cognitionId/external-evidence-progress', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'EXTERNAL_EVIDENCE_PROGRESS_INVALID');
    return JudgmentEvidenceProgressResponseSchema.parse(options.externalEvidenceRequest.readProgress(params.data.cognitionId));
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

  const reviewParamsSchema = z.object({ opportunityId: z.string().min(1).max(256) }).strict();
  const reviewFailure = (reply: Parameters<typeof sendError>[0], error: unknown) => {
    if (error instanceof Error && /^(JUDGMENT_REVIEW_|DELIVERY_BUDGET_EXHAUSTED|DISABLED_BY_USER)/u.test(error.message)) {
      return sendError(reply, 409, error.message);
    }
    throw error;
  };

  app.get('/api/v1/cognition/judgment-reviews', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return JudgmentReviewListSchema.parse(
      options.judgmentReviews
        .listPresentable(Date.now())
        .slice(0, 3)
        .flatMap((opportunity) => {
          const normativeText: string | null =
            opportunity.target.kind === 'JUDGMENT_REVISION'
              ? (options.judgmentStandards.feedbackTarget(opportunity.target.judgmentRevisionId)?.normativeText ?? null)
              : null;
          return opportunity.target.kind === 'JUDGMENT_REVISION' && normativeText === null ? [] : [{ ...opportunity, normativeText }];
        }),
    );
  });

  app.get('/api/v1/cognition/judgment-reviews/findings', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return JudgmentReviewFindingListSchema.parse(
      options.judgmentReviews.recentFindings().map(({ opportunity, finding }) => {
        const standard =
          opportunity.target.kind === 'JUDGMENT_REVISION' ? options.judgmentStandards.feedbackTarget(opportunity.target.judgmentRevisionId) : null;
        return {
          findingId: finding.findingId,
          opportunityId: finding.opportunityId,
          items: finding.items.map((item) => ({
            kind: item.kind,
            requirementDescription:
              item.requirementOrdinal === undefined ? null : (standard?.payload.evidenceRequirements[item.requirementOrdinal]?.description ?? null),
          })),
          reason: finding.reason,
        };
      }),
    );
  });

  app.post('/api/v1/cognition/judgment-reviews/:opportunityId/prepare', async (request, reply) => {
    const params = reviewParamsSchema.safeParse(request.params);
    const body = PrepareJudgmentReviewRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'JUDGMENT_REVIEW_COMMAND_INVALID');
    const sessionId = options.sessions.verify(webSessionToken(request))?.sessionId;
    if (sessionId === undefined) return sendError(reply, 401, 'WEB_SESSION_REQUIRED');
    try {
      return JudgmentReviewOpportunitySchema.parse(
        options.judgmentReviewCommands.prepareWorkshop({ ...body.data, opportunityId: params.data.opportunityId, sessionId }),
      );
    } catch (error) {
      return reviewFailure(reply, error);
    }
  });

  app.post('/api/v1/cognition/judgment-reviews/:opportunityId/render', async (request, reply) => {
    const params = reviewParamsSchema.safeParse(request.params);
    const body = ConfirmJudgmentReviewRenderRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'JUDGMENT_REVIEW_COMMAND_INVALID');
    try {
      return JudgmentReviewOpportunitySchema.parse(
        options.judgmentReviewCommands.confirmWorkshopRender({ ...body.data, opportunityId: params.data.opportunityId }),
      );
    } catch (error) {
      return reviewFailure(reply, error);
    }
  });

  app.post('/api/v1/cognition/judgment-reviews/:opportunityId/answers', async (request, reply) => {
    const params = reviewParamsSchema.safeParse(request.params);
    const body = CaptureJudgmentReviewAnswerRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'JUDGMENT_REVIEW_COMMAND_INVALID');
    try {
      return JudgmentReviewOpportunitySchema.parse(options.judgmentReviewCommands.captureAnswer({ ...body.data, opportunityId: params.data.opportunityId }));
    } catch (error) {
      return reviewFailure(reply, error);
    }
  });

  const reviewDispositionSchema = z.object({ expectedGeneration: z.number().int().min(1) }).strict();
  app.post('/api/v1/cognition/judgment-reviews/:opportunityId/snooze', async (request, reply) => {
    const params = reviewParamsSchema.safeParse(request.params);
    const body = reviewDispositionSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'JUDGMENT_REVIEW_COMMAND_INVALID');
    try {
      return JudgmentReviewOpportunitySchema.parse(options.judgmentReviewCommands.snooze({ ...body.data, opportunityId: params.data.opportunityId }));
    } catch (error) {
      return reviewFailure(reply, error);
    }
  });
  app.post('/api/v1/cognition/judgment-reviews/:opportunityId/dismiss', async (request, reply) => {
    const params = reviewParamsSchema.safeParse(request.params);
    const body = reviewDispositionSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'JUDGMENT_REVIEW_COMMAND_INVALID');
    try {
      return JudgmentReviewOpportunitySchema.parse(options.judgmentReviewCommands.dismiss({ ...body.data, opportunityId: params.data.opportunityId }));
    } catch (error) {
      return reviewFailure(reply, error);
    }
  });
}
