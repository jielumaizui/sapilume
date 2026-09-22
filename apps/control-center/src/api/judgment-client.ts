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
  type JudgmentReviewCard,
  JudgmentReviewListSchema,
  JudgmentReviewFindingListSchema,
  type JudgmentReviewFindingView,
  type JudgmentReviewOpportunityResponse,
  JudgmentReviewOpportunitySchema,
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
