import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SourceFolderConflict } from '../../modules/source-evidence/source-evidence-values.js';
import { decodeSourceListCursor, registerSourcesRoutes, sourceCursorMatchesFilters } from './sources-routes.js';

const filters = {
  sourceKind: 'FILE' as const,
  coverageState: 'PROCESSED' as const,
  folderId: 'folder-1',
  originAgentId: 'agent-1',
  receivedAfterMs: 10,
  receivedBeforeMs: 20,
};

describe('Source list cursor', () => {
  it('is byte-bounded and bound to every active filter', () => {
    const encoded = Buffer.from(
      JSON.stringify({
        receivedAtMs: 15,
        sourceId: 'source-1',
        filters,
      }),
    ).toString('base64url');
    const cursor = decodeSourceListCursor(encoded);
    expect(cursor).not.toBeNull();
    expect(sourceCursorMatchesFilters(cursor!, filters)).toBe(true);
    expect(sourceCursorMatchesFilters(cursor!, { ...filters, originAgentId: 'agent-2' })).toBe(false);
    expect(sourceCursorMatchesFilters(cursor!, { ...filters, receivedBeforeMs: 21 })).toBe(false);
    expect(decodeSourceListCursor('a'.repeat(4_097))).toBeNull();
  });
});

describe('Source list query boundary', () => {
  it('validates every request and keeps defaults independent of previous filters', async () => {
    const app = Fastify({ logger: false });
    const list = vi.fn().mockReturnValue([]);
    const count = vi.fn().mockReturnValue(0);
    registerSourcesRoutes({
      app,
      options: {
        sourceLibraryReadModel: { list, count },
        sourceEvidence: { exactQuoteIndexReadiness: () => 'CURRENT' },
        readModelStatus: {
          status: () => ({
            schemaVersion: 1,
            ownerWatermark: 0,
            latestWrittenOwnerWatermark: 0,
            displayCacheGeneration: 0,
            permissionGeneration: 0,
            deletionGeneration: 0,
            readiness: 'CURRENT',
            backlogCount: 0,
            lastErrorCode: null,
          }),
        },
      },
      requireWebSession: () => true,
      sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
    } as unknown as Parameters<typeof registerSourcesRoutes>[0]);
    try {
      const selected = await app.inject({
        method: 'GET',
        url: '/api/v1/sources?limit=120&sourceKind=WEB&coverageState=WAITING&folderId=folder&originAgentId=codex&receivedAfterMs=0&receivedBeforeMs=1',
      });
      expect(selected.statusCode).toBe(200);
      expect(list).toHaveBeenLastCalledWith({
        limit: 121,
        cursor: null,
        sourceKind: 'WEB',
        coverageState: 'WAITING',
        folderId: 'folder',
        originAgentId: 'codex',
        receivedAfterMs: 0,
        receivedBeforeMs: 1,
      });
      const defaults = await app.inject({ method: 'GET', url: '/api/v1/sources' });
      expect(defaults.statusCode).toBe(200);
      expect(list).toHaveBeenLastCalledWith({
        limit: 81,
        cursor: null,
        sourceKind: null,
        coverageState: null,
        folderId: null,
        originAgentId: null,
        receivedAfterMs: null,
        receivedBeforeMs: null,
      });
      expect((await app.inject({ method: 'GET', url: '/api/v1/sources?limit=1' })).statusCode).toBe(200);
      expect(list.mock.lastCall?.[0].limit).toBe(2);
      list.mockClear();
      count.mockClear();
      for (const query of [
        'limit=0',
        'limit=121',
        'limit=1.5',
        'limit=not-a-number',
        'sourceKind=UNKNOWN',
        'coverageState=UNKNOWN',
        'folderId=',
        'originAgentId=',
        'receivedAfterMs=-1',
        'receivedBeforeMs=0.5',
        'receivedAfterMs=1&receivedBeforeMs=1',
        'receivedAfterMs=2&receivedBeforeMs=1',
        'cursor=',
        `cursor=${'a'.repeat(4_097)}`,
        'unexpected=1',
      ]) {
        const invalid = await app.inject({ method: 'GET', url: `/api/v1/sources?${query}` });
        expect(invalid.statusCode, query).toBe(400);
        expect(invalid.json()).toEqual({ error: { code: 'SOURCE_QUERY_INVALID' } });
      }
      expect(list).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect((await app.inject({ method: 'GET', url: '/api/v1/sources?sourceKind=FILE&limit=50' })).statusCode).toBe(200);
      expect(list.mock.lastCall?.[0]).toMatchObject({ sourceKind: 'FILE', coverageState: null, limit: 51 });
    } finally {
      await app.close();
    }
  });
});

describe('Source folder routes', () => {
  const servers: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()?.close();
  });

  it('returns reparented child revisions and keeps stale delete commands conflict-safe', async () => {
    const app = Fastify({ logger: false });
    servers.push(app);
    const deleteSourceFolder = vi
      .fn()
      .mockReturnValueOnce([
        {
          folderId: 'child-1',
          parentFolderId: null,
          displayName: 'Child',
          folderRevision: 2,
          createdAtMs: 1,
          updatedAtMs: 2,
        },
      ])
      .mockImplementationOnce(() => {
        throw new SourceFolderConflict();
      });
    registerSourcesRoutes({
      app,
      options: { sourceEvidence: { deleteSourceFolder } },
      requireWebSession: () => true,
      sendError: (reply: FastifyReply, statusCode: number, code: string) => reply.code(statusCode).send({ error: { code } }),
    } as unknown as Parameters<typeof registerSourcesRoutes>[0]);

    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/v1/source-folders/parent-1',
      payload: { expectedFolderRevision: 1 },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({
      deleted: true,
      reparentedFolders: [{ folderId: 'child-1', parentFolderId: null, displayName: 'Child', folderRevision: 2 }],
    });

    const stale = await app.inject({
      method: 'DELETE',
      url: '/api/v1/source-folders/parent-1',
      payload: { expectedFolderRevision: 1 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: { code: 'SOURCE_FOLDER_CONFLICT' } });
  });
});
