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
