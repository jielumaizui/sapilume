import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheResponse } from './read-model-cache';

const cache = vi.hoisted(() => ({
  loadSession: vi.fn(),
  reconcile: vi.fn(),
  write: vi.fn(),
}));

vi.mock('../api/system-client', () => ({
  systemClient: { loadSession: cache.loadSession },
}));

vi.mock('./indexed-display-cache', () => ({
  displayCache: { reconcile: cache.reconcile, write: cache.write },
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

function session(workshop: ReturnType<typeof descriptor>, identity: { readonly installationId?: string; readonly userId?: string } = {}): ControlCenterSession {
  return {
    installationId: identity.installationId ?? 'installation-1',
    userControl: { userId: identity.userId ?? 'user-1' },
    readModels: {
      sources: descriptor(1),
      workshop,
      hive: descriptor(1),
    },
  } as ControlCenterSession;
}

describe('read-model display-cache write adoption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reconciles a stale condition once before storing the still-current response', async () => {
    const current = descriptor(7);
    const initialSession = session(descriptor(6));
    const confirmedSession = session(current);
    const response = { readModel: current, rows: [{ operationId: 'operation-1' }] };
    cache.write.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    cache.loadSession.mockResolvedValue(confirmedSession);
    cache.reconcile.mockResolvedValue(undefined);

    await cacheResponse(initialSession, 'workshop', 'all', response);

    expect(cache.write).toHaveBeenCalledTimes(2);
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledWith('installation-1', 'user-1', {
      sources: cacheDescriptor(descriptor(1)),
      workshop: cacheDescriptor(current),
      hive: cacheDescriptor(descriptor(1)),
    });
  });

  it('does not retry an obsolete response after the server condition advances', async () => {
    const response = { readModel: descriptor(7), rows: [{ operationId: 'operation-1' }] };
    cache.write.mockResolvedValueOnce(false);
    cache.loadSession.mockResolvedValue(session(descriptor(8)));
    cache.reconcile.mockResolvedValue(undefined);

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
    cache.reconcile.mockResolvedValue(undefined);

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
    cache.reconcile.mockResolvedValue(undefined);

    await cacheResponse(session(descriptor(6)), 'workshop', 'all', response);

    expect(cache.write).toHaveBeenCalledTimes(1);
    expect(cache.loadSession).toHaveBeenCalledTimes(1);
    expect(cache.reconcile).toHaveBeenCalledTimes(1);
  });
});
