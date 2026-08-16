import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CONNECTOR_CONTRACT_VERSION,
  type ContextDeliveryRequest,
} from '@sapilume/contracts/connector-contract';
import { registerCodexV13Routes } from './codex-v13-routes.js';

type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

describe('connector Context cancellation boundary', () => {
  it('passes the request-scoped signal into the gateway without replacing it', async () => {
    let contextHandler: RouteHandler | undefined;
    const app = {
      get: vi.fn(),
      post: vi.fn((path: string, handler: RouteHandler) => {
        if (path === '/internal/v1/exchange/context') contextHandler = handler;
      }),
    } as unknown as FastifyInstance;
    const signal = new AbortController().signal;
    const handleContextDelivery = vi.fn().mockResolvedValue({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'TIMEOUT',
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      explanationSummary: null,
    });
    registerCodexV13Routes({
      app,
      options: { codexAdapter: { handleContextDelivery } },
      requestSignal: () => signal,
      sendError: () => { throw new Error('unexpected connector error'); },
    } as unknown as Parameters<typeof registerCodexV13Routes>[0]);
    const body: ContextDeliveryRequest = {
      agentType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'Review the canonical owner',
      cwdHint: null,
    };

    await contextHandler?.({
      body,
      headers: {
        'x-sapilume-agent-binding': 'binding-secret',
        'x-sapilume-contract-version': String(CONNECTOR_CONTRACT_VERSION),
      },
    } as unknown as FastifyRequest, {} as FastifyReply);

    expect(contextHandler).toBeDefined();
    expect(handleContextDelivery).toHaveBeenCalledWith(body, 'binding-secret', signal);
  });
});
