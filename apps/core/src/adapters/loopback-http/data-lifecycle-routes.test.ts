import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataUseScopeAllAny } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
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

  it('refuses capture, external search and public fetch through the generic grant route', async () => {
    const app = Fastify({ logger: false });
    servers.push(app);
    const grantUse = vi.fn();
    registerDataLifecycleRoutes({
      app,
      options: { dataLifecycle: { grantUse } },
      requireWebSession: () => true,
      sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
    } as unknown as Parameters<typeof registerDataLifecycleRoutes>[0]);

    for (const useKind of ['USER_COMMAND_CAPTURE', 'EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH']) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/data-use-grants', payload: { useKind } });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: { code: 'DATA_USE_COMMAND_REQUIRES_OWNER_COMMAND' } });
    }
    expect(grantUse).not.toHaveBeenCalled();
  });

  it('preauthorizes exact purposes for same-generation verified profiles without activating them', async () => {
    const app = Fastify({ logger: false });
    servers.push(app);
    const destination = freezeModelDestination('https://models.example.test/v1/chat/completions');
    if (destination === null) throw new Error('test destination missing');
    const profile = {
      profileId: 'verified-llm',
      role: 'LLM' as const,
      state: 'verified' as 'candidate' | 'verified' | 'active' | 'retired',
      generation: 2,
      capabilityFingerprint: `sha256:${'a'.repeat(64)}`,
      destination,
    };
    const grantUse = vi.fn(() => ({ permissionId: 'grant-1', generation: 1, useKind: 'MODEL_PROCESSING' }));
    registerDataLifecycleRoutes({
      app,
      options: {
        dataLifecycle: { grantUse, listUseOverviews: () => [] },
        userControl: { getState: () => ({ userId: 'user-1' }), listCognitionModelProfiles: () => [profile] },
        transaction: (operation: () => unknown) => operation(),
        activityLog: { record: vi.fn() },
      },
      requireWebSession: () => true,
      sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
    } as unknown as Parameters<typeof registerDataLifecycleRoutes>[0]);
    const grant = (purpose: string, generation = 2, role = 'LLM') =>
      app.inject({
        method: 'POST',
        url: '/api/v1/data-use-grants',
        payload: {
          useKind: 'MODEL_PROCESSING',
          processingLocation: { mode: 'EXACT', value: 'REMOTE' },
          provider: { mode: 'EXACT', value: profile.profileId },
          profileGeneration: { mode: 'EXACT', value: generation },
          modelRole: { mode: 'EXACT', value: role },
          modelPurpose: { mode: 'EXACT', value: purpose },
          destinationFingerprint: { mode: 'EXACT', value: modelDestinationFingerprint(destination) },
        },
      });

    expect((await grant('EVOLUTION_EVALUATION')).statusCode).toBe(200);
    expect((await grant('EVOLUTION_PROPOSAL')).statusCode).toBe(200);
    expect((await grant('EVOLUTION_PROPOSAL', 2, 'EMBEDDING')).statusCode).toBe(409);
    expect((await grant('COGNITION_INTERPRETATION')).statusCode).toBe(200);
    expect((await grant('EVOLUTION_EVALUATION', 1)).statusCode).toBe(409);
    expect((await grant('EVOLUTION_EVALUATION', 2, 'EMBEDDING')).statusCode).toBe(409);
    profile.state = 'candidate';
    expect((await grant('EVOLUTION_EVALUATION')).statusCode).toBe(409);
    profile.state = 'retired';
    expect((await grant('EVOLUTION_EVALUATION')).statusCode).toBe(409);
    profile.state = 'active';
    expect((await grant('COGNITION_INTERPRETATION')).statusCode).toBe(200);
    expect(grantUse).toHaveBeenCalledTimes(4);
  });
});
