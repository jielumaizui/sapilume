import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionCacheRevision } from '../session/session-state';
import { cacheProtection, cacheResponse, readCachedResponse } from './read-model-cache';

const cache = vi.hoisted(() => ({
  loadSession: vi.fn(),
  reconcile: vi.fn(),
  write: vi.fn(),
  version: vi.fn(),
  readMatching: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('../api/system-client', () => ({
  systemClient: { loadSession: cache.loadSession },
}));

vi.mock('./indexed-display-cache', () => ({
  displayCache: { reconcile: cache.reconcile, write: cache.write, version: cache.version, readMatching: cache.readMatching, delete: cache.delete },
}));

const descriptor = (ownerWatermark: number): ControlCenterSession['readModels']['workshop'] => ({
  schemaVersion: 1,
  ownerWatermark,
  latestWrittenOwnerWatermark: ownerWatermark,
  displayCacheGeneration: 1,
  permissionGeneration: 2,
  deletionGeneration: 3,
  readiness: 'CURRENT',
  backlogCount: 0,
  lastErrorCode: null,
});

const cacheDescriptor = (readModel: ReturnType<typeof descriptor>) => ({
  generation: readModel.displayCacheGeneration,
  permissionGeneration: readModel.permissionGeneration,
  deletionGeneration: readModel.deletionGeneration,
  schemaVersion: readModel.schemaVersion,
  watermark: readModel.ownerWatermark,
});

function session(
  workshop: ReturnType<typeof descriptor>,
  identity: { readonly installationId?: string; readonly userId?: string; readonly sessionId?: string } = {},
): ControlCenterSession {
  return {
    installationId: identity.installationId ?? 'installation-1',
    sessionId: identity.sessionId ?? 'session-1',
    userControl: { userId: identity.userId ?? 'user-1' },
    readModels: {
      sources: descriptor(1),
      workshop,
      hive: descriptor(1),
    },
  } as ControlCenterSession;
}

describe('read-model display-cache write adoption', () => {
  it('invalidates transient read revisions on session rotation but preserves them on CSRF rotation', () => {
    const first = { ...session(descriptor(1)), sessionId: 'first' };
    const second = { ...first, sessionId: 'second' };
    for (const space of ['sources', 'workshop', 'hive'] as const) {
      expect(sessionCacheRevision(second, space)).not.toBe(sessionCacheRevision(first, space));
      expect(sessionCacheRevision({ ...first, csrfToken: 'rotated' }, space)).toBe(sessionCacheRevision(first, space));
    }
  });

  beforeEach(() => {
    vi.resetAllMocks();
    cache.version.mockResolvedValue(7);
    cache.reconcile.mockResolvedValue(8);
  });

  it.each(['initial-version', 'rejected-write', 'confirmation-version', 'session', 'reconcile'] as const)(
    'stops a cancelled write after the %s await without opening later writes',
    async (stage) => {
      const controller = new AbortController();
      const cancel = <T>(value: T) => {
        controller.abort();
        return Promise.resolve(value);
      };
      cache.write.mockResolvedValue(false);
      cache.loadSession.mockResolvedValue(session(descriptor(7)));
      if (stage === 'initial-version') cache.version.mockImplementationOnce(() => cancel(7));
      if (stage === 'rejected-write') cache.write.mockImplementationOnce(() => cancel(false));
      if (stage === 'confirmation-version') cache.version.mockResolvedValueOnce(7).mockImplementationOnce(() => cancel(7));
      if (stage === 'session') cache.loadSession.mockImplementationOnce(() => cancel(session(descriptor(7))));
      if (stage === 'reconcile') cache.reconcile.mockImplementationOnce(() => cancel(8));
      await expect(cacheResponse(session(descriptor(7)), 'workshop', 'all', { readModel: descriptor(7) }, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(cache.write).toHaveBeenCalledTimes(stage === 'initial-version' ? 0 : 1);
      expect(cache.loadSession).toHaveBeenCalledTimes(stage === 'session' || stage === 'reconcile' ? 1 : 0);
      expect(cache.reconcile).toHaveBeenCalledTimes(stage === 'reconcile' ? 1 : 0);
    },
  );

  it('returns confirmed protection even when optional cache storage is unavailable', async () => {
    const confirmed = session({ ...descriptor(7), permissionGeneration: 11 });
    cache.version.mockRejectedValue(new Error('DISPLAY_CACHE_OPEN_BLOCKED'));
    cache.loadSession.mockResolvedValue(confirmed);
    await expect(readCachedResponse({ safeParse: () => ({ success: false as const }) }, 'workshop', 'all')).resolves.toEqual({
      protection: cacheProtection(confirmed, 'workshop'),
      value: null,
    });
    expect(cache.reconcile).not.toHaveBeenCalled();
  });

  it('does not turn a failed authoritative session confirmation into a cache miss', async () => {
    const failure = new Error('SESSION_UNCONFIRMED');
    cache.loadSession.mockRejectedValue(failure);
    await expect(readCachedResponse({ safeParse: () => ({ success: false as const }) }, 'hive', ['left', 'right'])).rejects.toBe(failure);
    expect(cache.reconcile).not.toHaveBeenCalled();
    expect(cache.readMatching).not.toHaveBeenCalled();
  });

  it.each(['hit', 'invalidated', 'missing'] as const)('confirms a cache batch once and rejects partial or invalidated snapshots: %s', async (state) => {
    const responses = ['left', 'right'].map((tile) => ({ readModel: descriptor(1), tile }));
    cache.version.mockResolvedValueOnce(7).mockResolvedValue(state === 'invalidated' ? 9 : 8);
    cache.loadSession.mockResolvedValue(session(descriptor(1)));
    cache.readMatching.mockResolvedValueOnce({ value: responses[0] }).mockResolvedValueOnce(state === 'missing' ? null : { value: responses[1] });
    const schema = { safeParse: (value: unknown) => ({ success: true as const, data: value as (typeof responses)[number] }) };
    const result = await readCachedResponse(schema, 'hive', ['left', 'right']);
    expect(result).toEqual({ protection: cacheProtection(session(descriptor(1)), 'hive'), value: state === 'hit' ? responses : null });
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledTimes(1);
    expect(cache.readMatching.mock.calls).toEqual([
      [expect.objectContaining({ space: 'hive', queryKey: 'left', watermark: 1 }), 8, undefined],
      [expect.objectContaining({ space: 'hive', queryKey: 'right', watermark: 1 }), 8, undefined],
    ]);
  });

  it.each(['read', 'write'] as const)('captures the confirmation version before the %s network request', async (operation) => {
    let release!: (version: number) => void;
    const pendingVersion = new Promise<number>((resolve) => {
      release = resolve;
    });
    let versionRequested = false;
    if (operation === 'write') cache.version.mockResolvedValueOnce(5);
    cache.version.mockImplementationOnce(() => {
      versionRequested = true;
      return pendingVersion;
    });
    cache.write.mockResolvedValue(false);
    cache.readMatching.mockResolvedValue(null);
    cache.loadSession.mockResolvedValue(session(descriptor(7)));
    const request =
      operation === 'read'
        ? readCachedResponse(
            { safeParse: (value: unknown) => ({ success: true as const, data: value as { readModel: ReturnType<typeof descriptor> } }) },
            'workshop',
            'all',
          )
        : cacheResponse(session(descriptor(7)), 'workshop', 'all', { readModel: descriptor(7) });
    const settled = request.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(versionRequested).toBe(true));
      expect(cache.loadSession).not.toHaveBeenCalled();
      release(7);
      await request;
      expect(cache.loadSession).toHaveBeenCalledOnce();
      expect(cache.reconcile).toHaveBeenCalledWith('installation-1', 'user-1', 'session-1', expect.any(Object), 7, undefined);
      if (operation === 'read') expect(cache.readMatching).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }), 8, undefined);
      else expect(cache.write).toHaveBeenLastCalledWith(expect.any(Object), expect.any(Object), 8, undefined);
    } finally {
      release(7);
      await settled;
    }
  });

  it.each(['read', 'write'] as const)('stops %s adoption on a version conflict without fetching a new token', async (operation) => {
    cache.write.mockResolvedValue(false);
    cache.loadSession.mockResolvedValue(session(descriptor(7)));
    cache.reconcile.mockResolvedValue(null);
    if (operation === 'read') {
      await expect(readCachedResponse({ safeParse: () => ({ success: false as const }) }, 'workshop', 'all')).resolves.toEqual({
        protection: cacheProtection(session(descriptor(7)), 'workshop'),
        value: null,
      });
      expect(cache.write).not.toHaveBeenCalled();
      expect(cache.readMatching).not.toHaveBeenCalled();
    } else {
      await cacheResponse(session(descriptor(7)), 'workshop', 'all', { readModel: descriptor(7) });
      expect(cache.write).toHaveBeenCalledOnce();
    }
    expect(cache.version).toHaveBeenCalledTimes(operation === 'read' ? 1 : 2);
    expect(cache.loadSession).toHaveBeenCalledOnce();
    expect(cache.reconcile).toHaveBeenCalledOnce();
  });

  it('does not write across a confirmed session rotation with identical generations', async () => {
    cache.write.mockResolvedValue(false);
    cache.loadSession.mockResolvedValue(session(descriptor(7), { sessionId: 'session-2' }));
    await cacheResponse(session(descriptor(7)), 'workshop', 'all', { readModel: descriptor(7) });
    expect(cache.write).toHaveBeenCalledOnce();
    expect(cache.reconcile).toHaveBeenCalledWith('installation-1', 'user-1', 'session-2', expect.any(Object), 7, undefined);
  });

  it('reconciles a stale condition once before storing the still-current response', async () => {
    const current = descriptor(7);
    const initialSession = session(descriptor(6));
    const confirmedSession = session(current);
    const response = { readModel: current, rows: [{ operationId: 'operation-1' }] };
    cache.write.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    cache.loadSession.mockResolvedValue(confirmedSession);

    await cacheResponse(initialSession, 'workshop', 'all', response);

    expect(cache.write).toHaveBeenCalledTimes(2);
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledWith(
      'installation-1',
      'user-1',
      'session-1',
      {
        sources: cacheDescriptor(descriptor(1)),
        workshop: cacheDescriptor(current),
        hive: cacheDescriptor(descriptor(1)),
      },
      7,
      undefined,
    );
    expect(cache.write).toHaveBeenNthCalledWith(1, expect.any(Object), response, 7, undefined);
    expect(cache.write).toHaveBeenNthCalledWith(2, expect.any(Object), response, 8, undefined);
  });

  it('does not retry an obsolete response after the server condition advances', async () => {
    const response = { readModel: descriptor(7), rows: [{ operationId: 'operation-1' }] };
    cache.write.mockResolvedValueOnce(false);
    cache.loadSession.mockResolvedValue(session(descriptor(8)));

    await cacheResponse(session(descriptor(6)), 'workshop', 'all', response);

    expect(cache.write).toHaveBeenCalledTimes(1);
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledTimes(1);
  });

  it('does not retry after the confirmed installation changes', async () => {
    const current = descriptor(7);
    const response = { readModel: current, rows: [{ operationId: 'operation-1' }] };
    cache.write.mockResolvedValueOnce(false);
    cache.loadSession.mockResolvedValue(session(current, { installationId: 'installation-2' }));

    await cacheResponse(session(descriptor(6)), 'workshop', 'all', response);

    expect(cache.write).toHaveBeenCalledTimes(1);
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledTimes(1);
  });

  it('does not retry after the confirmed user changes', async () => {
    const current = descriptor(7);
    const response = { readModel: current, rows: [{ operationId: 'operation-1' }] };
    cache.write.mockResolvedValueOnce(false);
    cache.loadSession.mockResolvedValue(session(current, { userId: 'user-2' }));

    await cacheResponse(session(descriptor(6)), 'workshop', 'all', response);

    expect(cache.write).toHaveBeenCalledTimes(1);
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledTimes(1);
  });
});
