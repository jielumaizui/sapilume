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
}

export const judgmentClient = new JudgmentClient();
