import { describe, expect, it, vi } from 'vitest';
import type { DisplayCacheDescriptors, DisplayCacheKey, DisplayCacheRecord } from './display-cache-contract';
import { DisplayCacheEntryTooLarge, displayCacheKey, IndexedDisplayCache, InMemoryDisplayCacheBackend } from './indexed-display-cache';

const baseKey: DisplayCacheKey = {
  installation: 'installation-1',
  userId: 'user-1',
  sessionId: 'session-1',
  space: 'sources',
  generation: 4,
  permissionGeneration: 8,
  deletionGeneration: 3,
  schemaVersion: 1,
  watermark: 4,
  layoutVersion: null,
  queryKey: 'all:all:all',
};

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function descriptorsFor(sources: DisplayCacheKey): DisplayCacheDescriptors {
  return {
    sources: {
      generation: sources.generation,
      permissionGeneration: sources.permissionGeneration,
      deletionGeneration: sources.deletionGeneration,
      schemaVersion: sources.schemaVersion,
      watermark: sources.watermark,
    },
    workshop: {
      generation: 0,
      permissionGeneration: sources.permissionGeneration,
      deletionGeneration: sources.deletionGeneration,
      schemaVersion: 1,
      watermark: 0,
    },
    hive: { generation: 0, permissionGeneration: sources.permissionGeneration, deletionGeneration: sources.deletionGeneration, schemaVersion: 1, watermark: 0 },
  };
}

class ReadMatchingWithoutEnumerationBackend extends InMemoryDisplayCacheBackend {
  denyEnumeration = false;

  override metadata() {
    if (this.denyEnumeration) throw new Error('DISPLAY_CACHE_UNBOUNDED_LOOKUP');
    return super.metadata();
  }
}

class QuotaOnceBackend extends InMemoryDisplayCacheBackend {
  failNextPut = false;

  override put(record: DisplayCacheRecord<unknown>, expectedVersion: number) {
    if (this.failNextPut) {
      this.failNextPut = false;
      const failure = new Error('synthetic quota');
      failure.name = 'QuotaExceededError';
      return Promise.reject(failure);
    }
    return super.put(record, expectedVersion);
  }
}

class RepeatedQuotaBackend extends QuotaOnceBackend {
  override evict(force: boolean) {
    if (force) {
      const failure = new Error('synthetic quota');
      failure.name = 'QuotaExceededError';
      return Promise.reject(failure);
    }
    return super.evict(force);
  }
}

class PausingTouchBackend extends InMemoryDisplayCacheBackend {
  started = false;
  readonly release = deferred();
  private pause = true;

  override async touch<T>(key: string, lastAccessedAtMs: number): Promise<DisplayCacheRecord<T> | null> {
    if (this.pause) {
      this.pause = false;
      this.started = true;
      await this.release.promise;
    }
    return super.touch<T>(key, lastAccessedAtMs);
  }
}

class PausingPutBackend extends InMemoryDisplayCacheBackend {
  started = false;
  readonly release = deferred();
  private pause = true;

  override async put<T>(record: DisplayCacheRecord<T>, expectedVersion: number): Promise<boolean> {
    if (this.pause) {
      this.pause = false;
      this.started = true;
      await this.release.promise;
    }
    return super.put(record, expectedVersion);
  }
}

describe('bounded physical display cache', () => {
  it('rejects an old condition after another request adopts a complete newer snapshot', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    const oldVersion = await cache.version();
    const nextKey = { ...baseKey, generation: baseKey.generation + 1 };
    const nextVersion = await cache.reconcile(nextKey.installation, nextKey.userId, nextKey.sessionId, descriptorsFor(nextKey), oldVersion);
    expect(nextVersion).not.toBeNull();
    await expect(cache.write(nextKey, { rows: ['current'] }, nextVersion!)).resolves.toBe(true);
    await expect(cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), oldVersion)).resolves.toBeNull();
    await expect(cache.write(baseKey, { rows: ['obsolete'] }, oldVersion)).resolves.toBe(false);
    await expect(cache.read(nextKey)).resolves.toMatchObject({ value: { rows: ['current'] } });
    await expect(cache.read(baseKey)).resolves.toBeNull();
  });

  it.each(['clear', 'purge'] as const)('invalidates an admitted version when %s removes records', async (operation) => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write(baseKey, { rows: ['old'] }, version!);
    if (operation === 'clear') await cache.clear();
    else await cache.purge({ installation: baseKey.installation, userId: baseKey.userId, sessionId: baseKey.sessionId });
    expect(await cache.version()).toBeGreaterThan(version!);
    await expect(cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), version!)).resolves.toBeNull();
    await expect(cache.write(baseKey, { rows: ['resurrected'] }, version!)).resolves.toBe(false);
    await expect(cache.read(baseKey)).resolves.toBeNull();
  });

  it('isolates session rotation even when all read-model generation numbers repeat', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await expect(cache.write(baseKey, { rows: ['old session'] }, version!)).resolves.toBe(true);
    const nextKey = { ...baseKey, sessionId: 'session-2' };
    const adopted = await cache.reconcile(nextKey.installation, nextKey.userId, nextKey.sessionId, descriptorsFor(nextKey), await cache.version());
    expect(adopted).not.toBeNull();
    expect(displayCacheKey(nextKey)).not.toBe(displayCacheKey(baseKey));
    await expect(cache.read(baseKey)).resolves.toBeNull();
    await expect(cache.write(baseKey, { rows: ['late old session'] }, adopted!)).resolves.toBe(false);
    await expect(cache.write(nextKey, { rows: ['current session'] }, adopted!)).resolves.toBe(true);
    await expect(cache.read(nextKey)).resolves.toMatchObject({ value: { rows: ['current session'] } });
  });

  it('uses an exact Project-free installation/space/query/generation key', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write(baseKey, { rows: ['first'] }, version!);

    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, userId: 'user-2' }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, queryKey: 'FILE:all:all' }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, generation: 5 }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, permissionGeneration: 9 }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, deletionGeneration: 4 }));
    await expect(
      cache.readMatching<{ rows: string[] }>(
        {
          installation: baseKey.installation,
          userId: baseKey.userId,
          sessionId: baseKey.sessionId,
          space: baseKey.space,
          queryKey: baseKey.queryKey,
          generation: baseKey.generation,
          permissionGeneration: baseKey.permissionGeneration,
          deletionGeneration: baseKey.deletionGeneration,
          schemaVersion: baseKey.schemaVersion,
          watermark: baseKey.watermark,
        },
        version!,
      ),
    ).resolves.toMatchObject({ value: { rows: ['first'] } });
  });

  it('resolves the latest exact query without enumerating every cached record', async () => {
    const backend = new ReadMatchingWithoutEnumerationBackend();
    const cache = new IndexedDisplayCache(backend);
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write(baseKey, { rows: ['first'] }, version!);
    backend.denyEnumeration = true;

    await expect(
      cache.readMatching<{ rows: string[] }>(
        {
          installation: baseKey.installation,
          userId: baseKey.userId,
          sessionId: baseKey.sessionId,
          space: baseKey.space,
          queryKey: baseKey.queryKey,
          generation: baseKey.generation,
          permissionGeneration: baseKey.permissionGeneration,
          deletionGeneration: baseKey.deletionGeneration,
          schemaVersion: baseKey.schemaVersion,
          watermark: baseKey.watermark,
        },
        version!,
      ),
    ).resolves.toMatchObject({ value: { rows: ['first'] } });
  });

  it('fails closed and removes only a stale latest pointer when its record identity is missing or mismatched', async () => {
    const requested = {
      installation: baseKey.installation,
      userId: baseKey.userId,
      sessionId: baseKey.sessionId,
      space: baseKey.space,
      queryKey: baseKey.queryKey,
      generation: baseKey.generation,
      permissionGeneration: baseKey.permissionGeneration,
      deletionGeneration: baseKey.deletionGeneration,
      schemaVersion: baseKey.schemaVersion,
      watermark: baseKey.watermark,
    } as const;
    const mismatchedKeys: DisplayCacheKey[] = [
      { ...baseKey, queryKey: 'FILE:all:all' },
      { ...baseKey, generation: baseKey.generation + 1 },
      { ...baseKey, space: 'hive', generation: 0, watermark: 0, queryKey: '-1:1:-1:1', layoutVersion: 2 },
    ];

    for (const mismatchedKey of mismatchedKeys) {
      const backend = new InMemoryDisplayCacheBackend();
      const cache = new IndexedDisplayCache(backend);
      const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
      expect(version).not.toBeNull();
      await cache.write(baseKey, { rows: ['requested'] }, version!);
      const requestedRecord = await backend.get(displayCacheKey(baseKey));
      expect(requestedRecord).not.toBeNull();
      const descriptors = mismatchedKey.space === 'hive' ? descriptorsFor(baseKey) : descriptorsFor(mismatchedKey);
      const adopted = await cache.reconcile(mismatchedKey.installation, mismatchedKey.userId, mismatchedKey.sessionId, descriptors, await cache.version());
      expect(adopted).not.toBeNull();
      await cache.write(mismatchedKey, { rows: ['mismatched'] }, adopted!);
      const mismatchedRecord = await backend.get(displayCacheKey(mismatchedKey));
      expect(mismatchedRecord).not.toBeNull();
      const pointers = Reflect.get(backend, 'latestEntries') as Map<string, string>;
      pointers.set(requestedRecord!.lookupKey, mismatchedRecord!.cacheKey);

      await expect(cache.readMatching<{ rows: string[] }>(requested, adopted!)).resolves.toBeNull();
      expect(pointers.has(requestedRecord!.lookupKey)).toBe(false);
      await expect(cache.read<{ rows: string[] }>(mismatchedKey)).resolves.toMatchObject({ value: { rows: ['mismatched'] } });
      expect(pointers.get(mismatchedRecord!.lookupKey)).toBe(mismatchedRecord!.cacheKey);
    }

    const backend = new InMemoryDisplayCacheBackend();
    const cache = new IndexedDisplayCache(backend);
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write(baseKey, { rows: ['requested'] }, version!);
    const requestedRecord = await backend.get(displayCacheKey(baseKey));
    expect(requestedRecord).not.toBeNull();
    const pointers = Reflect.get(backend, 'latestEntries') as Map<string, string>;
    pointers.set(requestedRecord!.lookupKey, 'missing-cache-record');

    await expect(cache.readMatching<{ rows: string[] }>(requested, version!)).resolves.toBeNull();
    expect(pointers.has(requestedRecord!.lookupKey)).toBe(false);
    await expect(cache.read<{ rows: string[] }>(baseKey)).resolves.toMatchObject({ value: { rows: ['requested'] } });
  });

  it('physically removes old generations, installations and expired records', async () => {
    let nowMs = 1_000;
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend(), () => nowMs);
    const current = { ...baseKey, generation: 5, permissionGeneration: 9, deletionGeneration: 4, watermark: 5 };
    const other = { ...baseKey, installation: 'http://old.localhost:1/' };
    let previous: DisplayCacheKey | null = null;
    for (const key of [baseKey, current, other, current]) {
      const version = await cache.reconcile(key.installation, key.userId, key.sessionId, descriptorsFor(key), await cache.version());
      expect(version).not.toBeNull();
      if (previous !== null) {
        await expect(cache.read(previous)).resolves.toBeNull();
        expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
      }
      await expect(cache.write(key, { rows: ['current'] }, version!)).resolves.toBe(true);
      expect(await cache.stats()).toEqual({ records: 1, bytes: 20 });
      previous = key;
    }
    expect(await cache.stats()).toEqual({ records: 1, bytes: 20 });

    nowMs += 7 * 24 * 60 * 60 * 1_000;
    expect(await cache.reconcile(current.installation, current.userId, current.sessionId, descriptorsFor(current), await cache.version())).not.toBeNull();
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });

  it('evicts from the 75 percent high-water mark to at most 50 percent by LRU', async () => {
    let nowMs = 0;
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend(), () => ++nowMs);
    expect(await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version())).not.toBeNull();
    for (let index = 0; index < 1_537; index += 1) {
      await cache.write({ ...baseKey, queryKey: `query-${index}` }, { index }, await cache.version());
    }
    expect((await cache.stats()).records).toBeLessThanOrEqual(1_024);
    await expect(cache.read({ ...baseKey, queryKey: 'query-0' })).resolves.toBeNull();
    await expect(cache.read({ ...baseKey, queryKey: 'query-1536' })).resolves.not.toBeNull();
  });

  it('enforces the 64 MiB byte high-water mark independently of record count', async () => {
    let nowMs = 0;
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend(), () => ++nowMs);
    expect(await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version())).not.toBeNull();
    const payload = 'x'.repeat(450_000);
    let previousRecords = 0;
    let newestKey = baseKey;
    let evicted = false;
    for (let index = 0; index < 160; index += 1) {
      newestKey = { ...baseKey, queryKey: `large-${index}` };
      await cache.write(newestKey, { payload }, await cache.version());
      const stats = await cache.stats();
      if (stats.records < previousRecords) {
        expect(stats.bytes).toBeLessThanOrEqual(32 * 1024 * 1024);
        evicted = true;
        break;
      }
      previousRecords = stats.records;
    }

    expect(evicted).toBe(true);
    await expect(cache.read({ ...baseKey, queryKey: 'large-0' })).resolves.toBeNull();
    await expect(cache.read(newestKey)).resolves.not.toBeNull();
  });

  it('enforces the per-entry byte cap before touching storage', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    await expect(cache.write(baseKey, { payload: 'x'.repeat(512 * 1024) }, 1)).rejects.toBeInstanceOf(DisplayCacheEntryTooLarge);
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });

  it('frees an LRU half even when browser quota is below the configured cap', async () => {
    const backend = new QuotaOnceBackend();
    const cache = new IndexedDisplayCache(backend);
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write({ ...baseKey, queryKey: 'old-a' }, { rows: ['a'] }, version!);
    await cache.write({ ...baseKey, queryKey: 'old-b' }, { rows: ['b'] }, version!);
    backend.failNextPut = true;
    await expect(cache.write({ ...baseKey, queryKey: 'current' }, { rows: ['current'] }, version!)).resolves.toBe(false);
    expect((await cache.stats()).records).toBe(1);
    expect(await cache.version()).toBeGreaterThan(version!);
    await expect(cache.read({ ...baseKey, queryKey: 'current' })).resolves.toBeNull();
    await expect(cache.write(baseKey, { rows: ['late'] }, version!)).resolves.toBe(false);
    const adopted = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(adopted).not.toBeNull();
    await expect(cache.write({ ...baseKey, queryKey: 'current' }, { rows: ['current'] }, adopted!)).resolves.toBe(true);

    expect((await cache.stats()).records).toBe(2);
    await expect(cache.read({ ...baseKey, queryKey: 'old-a' })).resolves.toBeNull();
    await expect(cache.read({ ...baseKey, queryKey: 'current' })).resolves.not.toBeNull();
  });

  it('clears the owned stores when quota remains exhausted after bounded eviction', async () => {
    const backend = new RepeatedQuotaBackend();
    const cache = new IndexedDisplayCache(backend);
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write({ ...baseKey, queryKey: 'old-a' }, { rows: ['a'] }, version!);
    await cache.write({ ...baseKey, queryKey: 'old-b' }, { rows: ['b'] }, version!);
    backend.failNextPut = true;

    await expect(cache.write({ ...baseKey, queryKey: 'current' }, { rows: ['current'] }, version!)).resolves.toBe(false);
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
    expect(await cache.version()).toBeGreaterThan(version!);
    await expect(cache.write(baseKey, { rows: ['late'] }, version!)).resolves.toBe(false);
    const adopted = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(adopted).not.toBeNull();
    await expect(cache.write({ ...baseKey, queryKey: 'current' }, { rows: ['current'] }, adopted!)).resolves.toBe(true);

    expect(await cache.stats()).toEqual({ records: 1, bytes: 20 });
    await expect(cache.read({ ...baseKey, queryKey: 'old-b' })).resolves.toBeNull();
    await expect(cache.read({ ...baseKey, queryKey: 'current' })).resolves.not.toBeNull();
  });

  it('enumerates and purges one physical installation/space/query scope', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await expect(cache.write(baseKey, { rows: ['all'] }, version!)).resolves.toBe(true);
    await expect(cache.write({ ...baseKey, queryKey: 'FILE:all:all' }, { rows: ['file'] }, version!)).resolves.toBe(true);
    await expect(
      cache.write({ ...baseKey, space: 'hive', generation: 0, watermark: 0, queryKey: '-1:1:-1:1', layoutVersion: 2 }, { cells: [] }, version!),
    ).resolves.toBe(true);
    await cache.purge({
      installation: baseKey.installation,
      userId: baseKey.userId,
      sessionId: baseKey.sessionId,
      space: 'sources',
      queryKey: baseKey.queryKey,
    });
    expect(await cache.stats()).toMatchObject({ records: 2 });
    await expect(cache.read(baseKey)).resolves.toBeNull();
  });

  it('does not resurrect a record when purge commits between read and its access touch', async () => {
    const backend = new PausingTouchBackend();
    const cache = new IndexedDisplayCache(backend, () => 2_000);
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write(baseKey, { rows: ['old'] }, version!);
    const stored = await backend.get(displayCacheKey(baseKey));
    expect(stored).not.toBeNull();

    const read = cache.read(baseKey);
    const settled = read.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(backend.started).toBe(true));
      await cache.purge({ installation: baseKey.installation, userId: baseKey.userId, sessionId: baseKey.sessionId, space: 'sources' });
      backend.release.resolve();
      await expect(read).resolves.toBeNull();
      expect(await backend.metadata()).toEqual([]);
      await expect(backend.latest(stored!.lookupKey)).resolves.toBeNull();
    } finally {
      backend.release.resolve();
      await settled;
    }
  });

  it('rejects a delayed old-generation write without deleting the adopted generation', async () => {
    const backend = new PausingPutBackend();
    const cache = new IndexedDisplayCache(backend, () => 3_000);
    const currentKey: DisplayCacheKey = {
      ...baseKey,
      generation: 5,
      permissionGeneration: 9,
      deletionGeneration: 4,
      watermark: 5,
    };

    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    const delayedOldWrite = cache.write(baseKey, { rows: ['old'] }, version!);
    const settled = delayedOldWrite.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(backend.started).toBe(true));
      const adopted = await cache.reconcile(
        currentKey.installation,
        currentKey.userId,
        currentKey.sessionId,
        descriptorsFor(currentKey),
        await cache.version(),
      );
      expect(adopted).not.toBeNull();
      await expect(cache.write(currentKey, { rows: ['current'] }, adopted!)).resolves.toBe(true);
      backend.release.resolve();
      await expect(delayedOldWrite).resolves.toBe(false);
      await expect(cache.read(baseKey)).resolves.toBeNull();
      await expect(cache.read(currentKey)).resolves.toMatchObject({ value: { rows: ['current'] } });
      expect(await backend.metadata()).toHaveLength(1);
    } finally {
      backend.release.resolve();
      await settled;
    }
  });

  it('physically removes malformed persistent records instead of trusting TypeScript types', async () => {
    const backend = new InMemoryDisplayCacheBackend();
    const records = Reflect.get(backend, 'entries') as Map<string, unknown>;
    records.set('corrupt-record', { cacheKey: 'corrupt-record', lookupKey: 'corrupt-lookup' });
    const cache = new IndexedDisplayCache(backend);

    await cache.reconcile(
      baseKey.installation,
      baseKey.userId,
      baseKey.sessionId,
      {
        sources: { generation: 4, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 4 },
        workshop: { generation: 0, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 0 },
        hive: { generation: 0, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 0 },
      },
      await cache.version(),
    );

    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });

  it('rejects records whose persisted cache or lookup identity disagrees with the embedded key', async () => {
    const backend = new InMemoryDisplayCacheBackend();
    const cache = new IndexedDisplayCache(backend);
    const version = await cache.reconcile(baseKey.installation, baseKey.userId, baseKey.sessionId, descriptorsFor(baseKey), await cache.version());
    expect(version).not.toBeNull();
    await cache.write(baseKey, { rows: ['valid'] }, version!);
    const record = await backend.get(displayCacheKey(baseKey));
    expect(record).not.toBeNull();
    await backend.clear();
    const records = Reflect.get(backend, 'entries') as Map<string, unknown>;
    records.set(record!.cacheKey, { ...record!, lookupKey: 'corrupt-lookup' });

    await expect(cache.read(baseKey)).resolves.toBeNull();
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });
});
