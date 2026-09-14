import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataUseScopeAllAny } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { registerDataLifecycleRoutes } from './data-lifecycle-routes.js';

describe('data lifecycle routes', () => {
  const servers: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()?.close();
  });

  it('serves stable bounded revoked-grant history cursors', async () => {
    const app = Fastify({ logger: false });
    servers.push(app);
    const listGrantHistoryPage = vi
      .fn()
      .mockReturnValueOnce({
        grants: [
          {
            permissionId: 'revoked-1',
            useKind: 'NEW_CONVERSATION_CAPTURE',
            userId: 'user-1',
            scope: dataUseScopeAllAny(),
            state: 'revoked',
            generation: 2,
            retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
            createdAtMs: 1,
            updatedAtMs: 2,
          },
        ],
        nextCursor: { updatedAtMs: 2, permissionId: 'revoked-1' },
      })
      .mockReturnValueOnce({ grants: [], nextCursor: null });
    registerDataLifecycleRoutes({
      app,
      options: {
        dataLifecycle: { listGrantHistoryPage },
        userControl: { getState: () => ({ userId: 'user-1' }) },
      },
      requireWebSession: () => true,
      sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
    } as unknown as Parameters<typeof registerDataLifecycleRoutes>[0]);

    const first = await app.inject({ method: 'GET', url: '/api/v1/data-use-grants/history?limit=1' });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ grants: Array<{ permissionId: string; userId?: string }>; nextCursor: string | null }>();
    expect(firstBody.grants).toEqual([{ permissionId: 'revoked-1' }].map((grant) => expect.objectContaining(grant)));
    expect(firstBody.grants[0]?.userId).toBeUndefined();
    expect(firstBody.nextCursor).toEqual(expect.any(String));

    const second = await app.inject({ method: 'GET', url: `/api/v1/data-use-grants/history?cursor=${encodeURIComponent(firstBody.nextCursor!)}` });
    expect(second.statusCode).toBe(200);
    expect(listGrantHistoryPage).toHaveBeenLastCalledWith({
      userId: 'user-1',
      after: { updatedAtMs: 2, permissionId: 'revoked-1' },
      limit: 20,
    });
    const invalid = await app.inject({ method: 'GET', url: '/api/v1/data-use-grants/history?cursor=not-canonical' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ error: { code: 'DATA_USE_HISTORY_CURSOR_INVALID' } });
  });

  it('refuses USER_COMMAND_CAPTURE through the generic grant route', async () => {
    const app = Fastify({ logger: false });
    servers.push(app);
    const grantUse = vi.fn();
    registerDataLifecycleRoutes({
      app,
      options: { dataLifecycle: { grantUse } },
      requireWebSession: () => true,
      sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
    } as unknown as Parameters<typeof registerDataLifecycleRoutes>[0]);

    const response = await app.inject({ method: 'POST', url: '/api/v1/data-use-grants', payload: { useKind: 'USER_COMMAND_CAPTURE' } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: { code: 'DATA_USE_COMMAND_REQUIRES_OWNER_COMMAND' } });
    expect(grantUse).not.toHaveBeenCalled();
  });
});
