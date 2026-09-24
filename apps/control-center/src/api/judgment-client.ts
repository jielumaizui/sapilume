import {
  type ConfigureP5SettingsRequest,
  type CorrectJudgmentStandardRequest,
  type CreateJudgmentStandardRequest,
  type JudgmentStandardCommandResponse,
  JudgmentStandardCommandResponseSchema,
  type JudgmentStandardViewResponse,
  JudgmentStandardViewSchema,
  type P5SettingsResponse,
  P5SettingsResponseSchema,
  type DecisionSupportEnvelopeResponse,
  type DecisionSupportEnvelopeScopeRequest,
  type ApproveDecisionSupportEnvelopeRequest,
  DecisionSupportEnvelopeResponseSchema,
  DecisionSupportEnvelopeApprovalTextResponseSchema,
  type JudgmentReviewCard,
  JudgmentReviewListSchema,
  JudgmentReviewFindingListSchema,
  type JudgmentReviewFindingView,
  type JudgmentReviewOpportunityResponse,
  JudgmentReviewOpportunitySchema,
  type ExternalSearchProfileResponse,
  type SaveExternalSearchProfileRequest,
  ExternalSearchProfileResponseSchema,
  type ExternalSearchAuthorizationResponse,
  ExternalSearchAuthorizationResponseSchema,
  type ExternalSearchAuthorizationPreconditionsResponse,
  ExternalSearchAuthorizationPreconditionsResponseSchema,
  type ApproveExternalSearchAuthorizationRequest,
  type CreateExternalEvidenceRequestRequest,
  type ConfirmAutomaticExternalEvidenceQueryRequest,
  type ExternalEvidenceRequestResponse,
  ExternalEvidenceRequestResponseSchema,
  type JudgmentEvidenceProgress,
  JudgmentEvidenceProgressResponseSchema,
  type StartExternalEvidenceSearchRequest,
  type ExternalEvidenceSearchOperationResponse,
  ExternalEvidenceSearchOperationResponseSchema,
  type ExternalEvidenceSearchResultsResponse,
  ExternalEvidenceSearchResultsResponseSchema,
} from '@sapilume/core/control-center/judgment-contract';
import { type BrowserSessionTransport, browserSessionTransport } from './transport';

export class JudgmentClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  settings(signal?: AbortSignal): Promise<P5SettingsResponse> {
    return this.transport.read(P5SettingsResponseSchema, '/api/v1/p5/settings', undefined, signal);
  }

  configure(input: ConfigureP5SettingsRequest): Promise<P5SettingsResponse> {
    return this.transport.enqueueCommand('p5-settings', async () => P5SettingsResponseSchema.parse(await this.transport.command('/api/v1/p5/settings', input)));
  }

  decisionSupportEnvelope(signal?: AbortSignal): Promise<DecisionSupportEnvelopeResponse> {
    return this.transport.read(DecisionSupportEnvelopeResponseSchema, '/api/v1/p5/decision-support/envelope', undefined, signal);
  }

  decisionSupportApprovalText(scope: DecisionSupportEnvelopeScopeRequest, locale: 'en' | 'zh'): Promise<string> {
    return this.transport.enqueueCommand(
      'decision-support-envelope-preview',
      async () =>
        DecisionSupportEnvelopeApprovalTextResponseSchema.parse(
          await this.transport.command('/api/v1/p5/decision-support/envelope/approval-text', { scope, locale }),
        ).approvalText,
    );
  }

  approveDecisionSupportEnvelope(input: ApproveDecisionSupportEnvelopeRequest): Promise<DecisionSupportEnvelopeResponse> {
    return this.transport.enqueueCommand('decision-support-envelope', async () =>
      DecisionSupportEnvelopeResponseSchema.parse(await this.transport.command('/api/v1/p5/decision-support/envelope', input)),
    );
  }

  revokeDecisionSupportEnvelope(expectedGeneration: number): Promise<DecisionSupportEnvelopeResponse> {
    return this.transport.enqueueCommand('decision-support-envelope', async () =>
      DecisionSupportEnvelopeResponseSchema.parse(await this.transport.command('/api/v1/p5/decision-support/envelope/revoke', { expectedGeneration })),
    );
  }

  externalSearchProfile(signal?: AbortSignal): Promise<ExternalSearchProfileResponse> {
    return this.transport.read(ExternalSearchProfileResponseSchema, '/api/v1/p5/external-search/profile', undefined, signal);
  }

  saveExternalSearchProfile(input: SaveExternalSearchProfileRequest): Promise<ExternalSearchProfileResponse> {
    return this.transport.enqueueCommand('external-search-profile', async () =>
      ExternalSearchProfileResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/profile', input)),
    );
  }

  refreshExternalSearchAllowance(expectedGeneration: number): Promise<ExternalSearchProfileResponse> {
    return this.transport.enqueueCommand('external-search-profile', async () =>
      ExternalSearchProfileResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/profile/allowance/refresh', { expectedGeneration })),
    );
  }

  externalSearchAuthorization(signal?: AbortSignal): Promise<ExternalSearchAuthorizationResponse> {
    return this.transport.read(ExternalSearchAuthorizationResponseSchema, '/api/v1/p5/external-search/authorization', undefined, signal);
  }

  externalSearchPreconditions(signal?: AbortSignal): Promise<ExternalSearchAuthorizationPreconditionsResponse> {
    return this.transport.read(
      ExternalSearchAuthorizationPreconditionsResponseSchema,
      '/api/v1/p5/external-search/authorization/preconditions',
      undefined,
      signal,
    );
  }

  approveExternalSearch(input: ApproveExternalSearchAuthorizationRequest): Promise<ExternalSearchAuthorizationResponse> {
    return this.transport.enqueueCommand('external-search-authorization', async () =>
      ExternalSearchAuthorizationResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/authorization', input)),
    );
  }

  revokeExternalSearch(expectedGeneration: number): Promise<ExternalSearchAuthorizationResponse> {
    return this.transport.enqueueCommand('external-search-authorization', async () =>
      ExternalSearchAuthorizationResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/authorization/revoke', { expectedGeneration })),
    );
  }

  createExternalEvidenceRequest(input: CreateExternalEvidenceRequestRequest): Promise<ExternalEvidenceRequestResponse> {
    return this.transport.enqueueCommand(`external-evidence-request:${input.commandId}`, async () =>
      ExternalEvidenceRequestResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/requests', input)),
    );
  }

  confirmAutomaticExternalEvidenceQuery(input: ConfirmAutomaticExternalEvidenceQueryRequest): Promise<ExternalEvidenceRequestResponse> {
    return this.transport.enqueueCommand(`automatic-public-query:${input.commandId}`, async () =>
      ExternalEvidenceRequestResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/automatic-query-confirmations', input)),
    );
  }

  startExternalEvidenceSearch(input: StartExternalEvidenceSearchRequest): Promise<ExternalEvidenceSearchOperationResponse> {
    return this.transport.enqueueCommand(`external-evidence-search:${input.gapId}:${input.gapGeneration}`, async () =>
      ExternalEvidenceSearchOperationResponseSchema.parse(await this.transport.command('/api/v1/p5/external-search/operations', input)),
    );
  }

  externalEvidenceSearchOperation(operationId: string, signal?: AbortSignal): Promise<ExternalEvidenceSearchOperationResponse> {
    return this.transport.read(
      ExternalEvidenceSearchOperationResponseSchema,
      `/api/v1/p5/external-search/operations/${encodeURIComponent(operationId)}`,
      undefined,
      signal,
    );
  }

  externalEvidenceSearchOperationForPlan(planId: string, signal?: AbortSignal): Promise<ExternalEvidenceSearchOperationResponse | null> {
    return this.transport.read(
      ExternalEvidenceSearchOperationResponseSchema.nullable(),
      `/api/v1/p5/external-search/plans/${encodeURIComponent(planId)}/operation`,
      undefined,
      signal,
    );
  }

  externalEvidenceSearchResults(operationId: string, signal?: AbortSignal): Promise<ExternalEvidenceSearchResultsResponse> {
    return this.transport.read(
      ExternalEvidenceSearchResultsResponseSchema,
      `/api/v1/p5/external-search/operations/${encodeURIComponent(operationId)}/results`,
      undefined,
      signal,
    );
  }

  currentExternalEvidencePlan(cognitionId: string, requirementOrdinal: number, signal?: AbortSignal): Promise<ExternalEvidenceRequestResponse | null> {
    return this.transport.read(
      ExternalEvidenceRequestResponseSchema.nullable(),
      `/api/v1/cognition/judgment-standards/${encodeURIComponent(cognitionId)}/external-evidence-plan?requirementOrdinal=${requirementOrdinal}`,
      undefined,
      signal,
    );
  }

  checkpointExternalEvidencePlan(cognitionId: string, checkpointId: string, signal?: AbortSignal): Promise<ExternalEvidenceRequestResponse | null> {
    return this.transport.read(
      ExternalEvidenceRequestResponseSchema.nullable(),
      `/api/v1/cognition/judgment-standards/${encodeURIComponent(cognitionId)}/external-evidence-checkpoints/${encodeURIComponent(checkpointId)}/plan`,
      undefined,
      signal,
    );
  }

  externalEvidenceProgress(cognitionId: string, signal?: AbortSignal): Promise<JudgmentEvidenceProgress | null> {
    return this.transport.read(
      JudgmentEvidenceProgressResponseSchema,
      `/api/v1/cognition/judgment-standards/${encodeURIComponent(cognitionId)}/external-evidence-progress`,
      undefined,
      signal,
    );
  }

  create(input: CreateJudgmentStandardRequest): Promise<JudgmentStandardCommandResponse> {
    return this.transport.enqueueCommand(`judgment-standard:${input.commandId}`, async () =>
      JudgmentStandardCommandResponseSchema.parse(await this.transport.command('/api/v1/cognition/judgment-standards', input)),
    );
  }

  correct(cognitionId: string, input: CorrectJudgmentStandardRequest): Promise<JudgmentStandardCommandResponse> {
    return this.transport.enqueueCommand(`judgment-standard:${cognitionId}`, async () =>
      JudgmentStandardCommandResponseSchema.parse(
        await this.transport.command(`/api/v1/cognition/judgment-standards/${encodeURIComponent(cognitionId)}/corrections`, input),
      ),
    );
  }

  read(cognitionId: string, signal?: AbortSignal): Promise<JudgmentStandardViewResponse> {
    return this.transport.read(JudgmentStandardViewSchema, `/api/v1/cognition/judgment-standards/${encodeURIComponent(cognitionId)}`, undefined, signal);
  }

  reviews(signal?: AbortSignal): Promise<readonly JudgmentReviewCard[]> {
    return this.transport.read(JudgmentReviewListSchema, '/api/v1/cognition/judgment-reviews', undefined, signal);
  }

  reviewFindings(signal?: AbortSignal): Promise<readonly JudgmentReviewFindingView[]> {
    return this.transport.read(JudgmentReviewFindingListSchema, '/api/v1/cognition/judgment-reviews/findings', undefined, signal);
  }

  prepareReview(opportunityId: string, expectedGeneration: number, safeToInterrupt: boolean): Promise<JudgmentReviewOpportunityResponse> {
    return this.transport.enqueueCommand(`judgment-review:${opportunityId}`, async () =>
      JudgmentReviewOpportunitySchema.parse(
        await this.transport.command(`/api/v1/cognition/judgment-reviews/${encodeURIComponent(opportunityId)}/prepare`, {
          expectedGeneration,
          safeToInterrupt,
        }),
      ),
    );
  }

  confirmReviewRender(opportunityId: string, expectedGeneration: number, presentationRef: string): Promise<JudgmentReviewOpportunityResponse> {
    return this.transport.enqueueCommand(`judgment-review:${opportunityId}`, async () =>
      JudgmentReviewOpportunitySchema.parse(
        await this.transport.command(`/api/v1/cognition/judgment-reviews/${encodeURIComponent(opportunityId)}/render`, { expectedGeneration, presentationRef }),
      ),
    );
  }

  answerReview(opportunityId: string, input: { expectedGeneration: number; commandId: string; text: string }): Promise<JudgmentReviewOpportunityResponse> {
    return this.transport.enqueueCommand(`judgment-review:${opportunityId}`, async () =>
      JudgmentReviewOpportunitySchema.parse(
        await this.transport.command(`/api/v1/cognition/judgment-reviews/${encodeURIComponent(opportunityId)}/answers`, input),
      ),
    );
  }

  snoozeReview(opportunityId: string, expectedGeneration: number): Promise<JudgmentReviewOpportunityResponse> {
    return this.transport.enqueueCommand(`judgment-review:${opportunityId}`, async () =>
      JudgmentReviewOpportunitySchema.parse(
        await this.transport.command(`/api/v1/cognition/judgment-reviews/${encodeURIComponent(opportunityId)}/snooze`, { expectedGeneration }),
      ),
    );
  }

  dismissReview(opportunityId: string, expectedGeneration: number): Promise<JudgmentReviewOpportunityResponse> {
    return this.transport.enqueueCommand(`judgment-review:${opportunityId}`, async () =>
      JudgmentReviewOpportunitySchema.parse(
        await this.transport.command(`/api/v1/cognition/judgment-reviews/${encodeURIComponent(opportunityId)}/dismiss`, { expectedGeneration }),
      ),
    );
  }
}

export const judgmentClient = new JudgmentClient();
