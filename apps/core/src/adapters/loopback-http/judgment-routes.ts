import { z } from 'zod';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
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
} from './contracts/judgment.js';
import type { VerticalRouteContext } from './route-context.js';

type JudgmentRouteContext = VerticalRouteContext<
  'judgmentStandards' | 'p5Settings' | 'judgmentReviews' | 'judgmentReviewCommands' | 'transaction' | 'sessions',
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
        return P5SettingsResponseSchema.parse({ ...after, restoreEpoch: options.judgmentStandards.restoreEpoch() });
      });
    } catch (error) {
      return commandFailure(reply, error);
    }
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
            opportunity.target.kind === 'OUTCOME_REF'
              ? null
              : (options.judgmentStandards.feedbackTarget(opportunity.target.judgmentRevisionId)?.normativeText ?? null);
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
