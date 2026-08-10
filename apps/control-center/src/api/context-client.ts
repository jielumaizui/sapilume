import {
  ContextPackExplanationResponseSchema,
  type ContextPackExplanationResponse,
} from '@sapilume/core/control-center/context-contract';
import { BrowserSessionTransport, browserSessionTransport } from './transport';

export class ContextClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  contextPackExplanation(
    packId: string,
    projectId: string,
    cognitionId?: string,
    signal?: AbortSignal,
  ): Promise<ContextPackExplanationResponse> {
    return this.transport.read(
      ContextPackExplanationResponseSchema,
      `/api/v1/context-packs/${encodeURIComponent(packId)}/explanation`,
      { projectId, ...(cognitionId === undefined ? {} : { cognitionId }) },
      signal,
    );
  }
}

export const contextClient = new ContextClient();
