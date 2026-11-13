import { describe, expect, it, vi } from 'vitest';
import type { DisplayCacheDescriptors, DisplayCacheKey } from './display-cache-contract';
import { displayCacheKey, IndexedDisplayCache, InMemoryDisplayCacheBackend } from './indexed-display-cache';

const key: DisplayCacheKey = {
  installation: 'synthetic-installation',
  userId: 'synthetic-user',
  sessionId: 'synthetic-session',
  space: 'hive',
  generation: 1,
  permissionGeneration: 1,
  deletionGeneration: 0,
  schemaVersion: 1,
  watermark: 1,
  layoutVersion: 1,
  queryKey: 'viewport',
};
const descriptor = { generation: 1, permissionGeneration: 1, deletionGeneration: 0, schemaVersion: 1, watermark: 1 };
const descriptors: DisplayCacheDescriptors = { sources: descriptor, workshop: descriptor, hive: descriptor };

async function fixture() {
  const backend = new InMemoryDisplayCacheBackend();
  const cache = new IndexedDisplayCache(backend);
  const version = await cache.reconcile(key.installation, key.userId, key.sessionId, descriptors, await cache.version());
  if (version === null) throw new Error('Fixture condition adoption failed');
  return { backend, cache, version };
}

describe('display cache cancellation through the actual memory owner', () => {
  it('retains a quota cleanup failure when cancellation arrives before its rejection and starts no clear', async () => {
    const { backend, cache, version } = await fixture();
    const controller = new AbortController();
    vi.spyOn(backend, 'put').mockRejectedValue(new DOMException('Synthetic put quota', 'QuotaExceededError'));
    const failure = new DOMException('Synthetic cleanup failure', 'UnknownError');
    vi.spyOn(backend, 'evict').mockImplementation(async () => {
      controller.abort();
      throw failure;
    });
    const clear = vi.spyOn(backend, 'clear');
    await expect(cache.write(key, 'uncommitted', version, controller.signal)).rejects.toBe(failure);
    expect(clear).not.toHaveBeenCalled();
  });
  it.each(['QuotaExceededError', 'UnknownError'])('preserves a storage %s when cancellation arrives before its rejection is observed', async (name) => {
    const { backend, cache, version } = await fixture();
    const controller = new AbortController();
    const failure = new DOMException('Synthetic storage failure before caller cancellation', name);
    vi.spyOn(backend, 'put').mockImplementation(async () => {
      controller.abort();
      throw failure;
    });
    const evict = vi.spyOn(backend, 'evict');
    const clear = vi.spyOn(backend, 'clear');
    await expect(cache.write(key, 'uncommitted', version, controller.signal)).rejects.toBe(failure);
    expect(evict).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(await backend.metadata()).toEqual([]);
  });
  it('rejects an already cancelled operation before every cancellable storage entry', async () => {
    const { backend, cache, version } = await fixture();
    await cache.write(key, { cells: ['original'] }, version);
    const record = (await backend.get(displayCacheKey(key)))!;
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;
    for (const operation of [
      () => backend.version(signal),
      () => backend.get(record.cacheKey, signal),
      () => backend.latest(record.lookupKey, signal),
      () => backend.touch(record.cacheKey, Date.now() + 10, signal),
      () => backend.put({ ...record, value: 'late' }, version, signal),
      () => backend.reconcile(key.installation, key.userId, key.sessionId, descriptors, Date.now(), version, signal),
      () => backend.evict(true, signal),
      () => backend.delete([record.cacheKey], signal),
      () => backend.clear(signal),
      () => cache.write(key, 'late', version, signal),
      () => cache.read(key, signal),
    ])
      await expect(operation()).rejects.toMatchObject({ name: 'AbortError' });
    expect(await backend.get(record.cacheKey)).toEqual(record);
    expect(await backend.version()).toBe(version);
    await cache.purge({ installation: key.installation, userId: key.userId, sessionId: key.sessionId });
    expect(await backend.metadata()).toEqual([]);
  });

  it('stops after an asynchronous read before opening its mutating access touch', async () => {
    const { backend, cache, version } = await fixture();
    await cache.write(key, 'original', version);
    const before = await backend.get(displayCacheKey(key));
    const controller = new AbortController();
    const get = backend.get.bind(backend);
    vi.spyOn(backend, 'get').mockImplementation(async (cacheKey, signal) => {
      const record = await get(cacheKey, signal);
      controller.abort();
      return record;
    });
    const touch = vi.spyOn(backend, 'touch');
    await expect(cache.read(key, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(touch).not.toHaveBeenCalled();
    expect(await get(displayCacheKey(key))).toEqual(before);
  });

  it('returns a definite committed write and only finishes its retention cleanup after commit wins cancellation', async () => {
    const { backend, cache, version } = await fixture();
    const controller = new AbortController();
    const put = backend.put.bind(backend);
    vi.spyOn(backend, 'put').mockImplementation(async (record, expectedVersion, signal) => {
      const committed = await put(record, expectedVersion, signal);
      controller.abort();
      return committed;
    });
    const evict = vi.spyOn(backend, 'evict');
    await expect(cache.write(key, 'committed', version, controller.signal)).resolves.toBe(true);
    expect(evict).toHaveBeenCalledExactlyOnceWith(false);
    expect(await cache.read(key)).toMatchObject({ value: 'committed' });
  });
});
