import type { ContextPackExplanationResponse, ContextRenderReceiptCommand, ContextRenderReceiptResponse } from '@sapilume/core/control-center/context-contract';
import { type BrowserSessionTransport, browserSessionTransport } from './transport';

export class ContextClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  async contextPackExplanation(packId: string, cognitionId?: string, signal?: AbortSignal): Promise<ContextPackExplanationResponse> {
    const { ContextPackExplanationResponseSchema } = await import('@sapilume/core/control-center/context-contract');
    return this.transport.read(
      ContextPackExplanationResponseSchema,
      `/api/v1/context-packs/${encodeURIComponent(packId)}/explanation`,
      cognitionId === undefined ? undefined : { cognitionId },
      signal,
    );
  }

  recordDecisionRender(packId: string, input: ContextRenderReceiptCommand, signal?: AbortSignal): Promise<ContextRenderReceiptResponse> {
    return this.transport.enqueueCommand(`decision-render:${packId}`, async () => {
      const { ContextRenderReceiptResponseSchema } = await import('@sapilume/core/control-center/context-contract');
      signal?.throwIfAborted();
      return ContextRenderReceiptResponseSchema.parse(
        await this.transport.command(`/api/v1/context-packs/${encodeURIComponent(packId)}/render-receipt`, input, 'POST', signal),
      );
    });
  }
}

export const contextClient = new ContextClient();
