import { describe, expect, it } from 'vitest';
import type { DisplayCacheDescriptors, DisplayCacheKey, DisplayCacheRecord } from './display-cache-contract';
import { DisplayCacheEntryTooLarge, displayCacheKey, IndexedDisplayCache, InMemoryDisplayCacheBackend } from './indexed-display-cache';

const baseKey: DisplayCacheKey = {
  installation: 'installation-1',
  userId: 'user-1',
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

  override records() {
    if (this.denyEnumeration) throw new Error('DISPLAY_CACHE_UNBOUNDED_LOOKUP');
    return super.records();
  }
}

class QuotaOnceBackend extends InMemoryDisplayCacheBackend {
  failNextPut = false;

  override put(record: DisplayCacheRecord<unknown>) {
    if (this.failNextPut) {
      this.failNextPut = false;
      const failure = new Error('synthetic quota');
      failure.name = 'QuotaExceededError';
      return Promise.reject(failure);
    }
    return super.put(record);
  }
}

class RepeatedQuotaBackend extends InMemoryDisplayCacheBackend {
  failures = 0;

  override put(record: DisplayCacheRecord<unknown>) {
    if (this.failures > 0) {
      this.failures -= 1;
      const failure = new Error('synthetic quota');
      failure.name = 'QuotaExceededError';
      return Promise.reject(failure);
    }
    return super.put(record);
  }
}

class PausingTouchBackend extends InMemoryDisplayCacheBackend {
  readonly started = deferred();
  readonly release = deferred();
  private pause = true;

  override async touch<T>(key: string, lastAccessedAtMs: number): Promise<DisplayCacheRecord<T> | null> {
    if (this.pause) {
      this.pause = false;
      this.started.resolve();
      await this.release.promise;
    }
    return super.touch<T>(key, lastAccessedAtMs);
  }
}

class PausingPutBackend extends InMemoryDisplayCacheBackend {
  readonly started = deferred();
  readonly release = deferred();
  private pause = true;

  override async put<T>(record: DisplayCacheRecord<T>): Promise<boolean> {
    if (this.pause) {
      this.pause = false;
      this.started.resolve();
      await this.release.promise;
    }
    return super.put(record);
  }
}

describe('bounded physical display cache', () => {
  it('uses an exact Project-free installation/space/query/generation key', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    await cache.write(baseKey, { rows: ['first'] });

    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, userId: 'user-2' }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, queryKey: 'FILE:all:all' }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, generation: 5 }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, permissionGeneration: 9 }));
    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, deletionGeneration: 4 }));
    await expect(
      cache.readMatching<{ rows: string[] }>({
        installation: baseKey.installation,
        userId: baseKey.userId,
        space: baseKey.space,
        queryKey: baseKey.queryKey,
        generation: baseKey.generation,
        permissionGeneration: baseKey.permissionGeneration,
        deletionGeneration: baseKey.deletionGeneration,
        schemaVersion: baseKey.schemaVersion,
        watermark: baseKey.watermark,
      }),
    ).resolves.toMatchObject({ value: { rows: ['first'] } });
  });

  it('resolves the latest exact query without enumerating every cached record', async () => {
    const backend = new ReadMatchingWithoutEnumerationBackend();
    const cache = new IndexedDisplayCache(backend);
    await cache.write(baseKey, { rows: ['first'] });
    backend.denyEnumeration = true;

    await expect(
      cache.readMatching<{ rows: string[] }>({
        installation: baseKey.installation,
        userId: baseKey.userId,
        space: baseKey.space,
        queryKey: baseKey.queryKey,
        generation: baseKey.generation,
        permissionGeneration: baseKey.permissionGeneration,
        deletionGeneration: baseKey.deletionGeneration,
        schemaVersion: baseKey.schemaVersion,
        watermark: baseKey.watermark,
      }),
    ).resolves.toMatchObject({ value: { rows: ['first'] } });
  });

  it('fails closed and removes only a stale latest pointer when its record identity is missing or mismatched', async () => {
    const requested = {
      installation: baseKey.installation,
      userId: baseKey.userId,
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
      { ...baseKey, space: 'hive', queryKey: '-1:1:-1:1', layoutVersion: 2 },
    ];

    for (const mismatchedKey of mismatchedKeys) {
      const backend = new InMemoryDisplayCacheBackend();
      const cache = new IndexedDisplayCache(backend);
      await cache.write(baseKey, { rows: ['requested'] });
      const requestedRecord = await backend.get(displayCacheKey(baseKey));
      expect(requestedRecord).not.toBeNull();
      await cache.write(mismatchedKey, { rows: ['mismatched'] });
      const mismatchedRecord = await backend.get(displayCacheKey(mismatchedKey));
      expect(mismatchedRecord).not.toBeNull();
      const pointers = Reflect.get(backend, 'latestEntries') as Map<string, string>;
      pointers.set(requestedRecord!.lookupKey, mismatchedRecord!.cacheKey);

      await expect(cache.readMatching<{ rows: string[] }>(requested)).resolves.toBeNull();
      expect(pointers.has(requestedRecord!.lookupKey)).toBe(false);
      await expect(cache.read<{ rows: string[] }>(mismatchedKey)).resolves.toMatchObject({ value: { rows: ['mismatched'] } });
      expect(pointers.get(mismatchedRecord!.lookupKey)).toBe(mismatchedRecord!.cacheKey);
    }

    const backend = new InMemoryDisplayCacheBackend();
    const cache = new IndexedDisplayCache(backend);
    await cache.write(baseKey, { rows: ['requested'] });
    const requestedRecord = await backend.get(displayCacheKey(baseKey));
    expect(requestedRecord).not.toBeNull();
    const pointers = Reflect.get(backend, 'latestEntries') as Map<string, string>;
    pointers.set(requestedRecord!.lookupKey, 'missing-cache-record');

    await expect(cache.readMatching<{ rows: string[] }>(requested)).resolves.toBeNull();
    expect(pointers.has(requestedRecord!.lookupKey)).toBe(false);
    await expect(cache.read<{ rows: string[] }>(baseKey)).resolves.toMatchObject({ value: { rows: ['requested'] } });
  });

  it('physically removes old generations, installations and expired records', async () => {
    let nowMs = 1_000;
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend(), () => nowMs);
    await cache.write(baseKey, { rows: ['old'] });
    await cache.write(
      {
        ...baseKey,
        generation: 5,
        permissionGeneration: 9,
        deletionGeneration: 4,
        watermark: 5,
      },
      { rows: ['current'] },
    );
    expect(await cache.stats()).toEqual({ records: 1, bytes: 20 });

    await cache.write({ ...baseKey, installation: 'http://old.localhost:1/' }, { rows: ['other'] });
    await cache.reconcile(baseKey.installation, baseKey.userId, {
      sources: { generation: 5, permissionGeneration: 9, deletionGeneration: 4, schemaVersion: 1, watermark: 5 },
      workshop: { generation: 0, permissionGeneration: 9, deletionGeneration: 4, schemaVersion: 1, watermark: 0 },
      hive: { generation: 0, permissionGeneration: 9, deletionGeneration: 4, schemaVersion: 1, watermark: 0 },
    });
    expect(await cache.stats()).toEqual({ records: 1, bytes: 20 });

    nowMs += 7 * 24 * 60 * 60 * 1_000;
    await cache.reconcile(baseKey.installation, baseKey.userId, {
      sources: { generation: 5, permissionGeneration: 9, deletionGeneration: 4, schemaVersion: 1, watermark: 5 },
      workshop: { generation: 0, permissionGeneration: 9, deletionGeneration: 4, schemaVersion: 1, watermark: 0 },
      hive: { generation: 0, permissionGeneration: 9, deletionGeneration: 4, schemaVersion: 1, watermark: 0 },
    });
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });

  it('evicts from the 75 percent high-water mark to at most 50 percent by LRU', async () => {
    let nowMs = 0;
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend(), () => ++nowMs);
    for (let index = 0; index < 1_537; index += 1) {
      await cache.write({ ...baseKey, queryKey: `query-${index}` }, { index });
    }
    expect((await cache.stats()).records).toBeLessThanOrEqual(1_024);
    await expect(cache.read({ ...baseKey, queryKey: 'query-0' })).resolves.toBeNull();
    await expect(cache.read({ ...baseKey, queryKey: 'query-1536' })).resolves.not.toBeNull();
  });

  it('enforces the 64 MiB byte high-water mark independently of record count', async () => {
    let nowMs = 0;
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend(), () => ++nowMs);
    const payload = 'x'.repeat(450_000);
    let previousRecords = 0;
    let newestKey = baseKey;
    let evicted = false;
    for (let index = 0; index < 160; index += 1) {
      newestKey = { ...baseKey, queryKey: `large-${index}` };
      await cache.write(newestKey, { payload });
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
    await expect(cache.write(baseKey, { payload: 'x'.repeat(512 * 1024) })).rejects.toBeInstanceOf(DisplayCacheEntryTooLarge);
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });

  it('frees an LRU half even when browser quota is below the configured cap', async () => {
    const backend = new QuotaOnceBackend();
    const cache = new IndexedDisplayCache(backend);
    await cache.write({ ...baseKey, queryKey: 'old-a' }, { rows: ['a'] });
    await cache.write({ ...baseKey, queryKey: 'old-b' }, { rows: ['b'] });
    backend.failNextPut = true;
    await cache.write({ ...baseKey, queryKey: 'current' }, { rows: ['current'] });

    expect((await cache.stats()).records).toBe(2);
    await expect(cache.read({ ...baseKey, queryKey: 'old-a' })).resolves.toBeNull();
    await expect(cache.read({ ...baseKey, queryKey: 'current' })).resolves.not.toBeNull();
  });

  it('clears the owned stores when quota remains exhausted after bounded eviction', async () => {
    const backend = new RepeatedQuotaBackend();
    const cache = new IndexedDisplayCache(backend);
    await cache.write({ ...baseKey, queryKey: 'old-a' }, { rows: ['a'] });
    await cache.write({ ...baseKey, queryKey: 'old-b' }, { rows: ['b'] });
    backend.failures = 2;

    await cache.write({ ...baseKey, queryKey: 'current' }, { rows: ['current'] });

    expect(await cache.stats()).toEqual({ records: 1, bytes: 20 });
    await expect(cache.read({ ...baseKey, queryKey: 'old-b' })).resolves.toBeNull();
    await expect(cache.read({ ...baseKey, queryKey: 'current' })).resolves.not.toBeNull();
  });

  it('enumerates and purges one physical installation/space/query scope', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    await cache.write(baseKey, { rows: ['all'] });
    await cache.write({ ...baseKey, queryKey: 'FILE:all:all' }, { rows: ['file'] });
    await cache.write({ ...baseKey, space: 'hive', queryKey: '-1:1:-1:1', layoutVersion: 2 }, { cells: [] });
    await cache.purge({
      installation: baseKey.installation,
      userId: baseKey.userId,
      space: 'sources',
      queryKey: baseKey.queryKey,
    });
    expect(await cache.stats()).toMatchObject({ records: 2 });
    await expect(cache.read(baseKey)).resolves.toBeNull();
  });

  it('does not resurrect a record when purge commits between read and its access touch', async () => {
    const backend = new PausingTouchBackend();
    const cache = new IndexedDisplayCache(backend, () => 2_000);
    await cache.write(baseKey, { rows: ['old'] });
    const stored = await backend.get(displayCacheKey(baseKey));
    expect(stored).not.toBeNull();

    const read = cache.read(baseKey);
    await backend.started.promise;
    await cache.purge({ installation: baseKey.installation, userId: baseKey.userId, space: 'sources' });
    backend.release.resolve();

    await expect(read).resolves.toBeNull();
    expect(await backend.records()).toEqual([]);
    await expect(backend.latest(stored!.lookupKey)).resolves.toBeNull();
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

    const delayedOldWrite = cache.write(baseKey, { rows: ['old'] });
    await backend.started.promise;
    await cache.reconcile(currentKey.installation, currentKey.userId, descriptorsFor(currentKey));
    await expect(cache.write(currentKey, { rows: ['current'] })).resolves.toBe(true);
    backend.release.resolve();
    await expect(delayedOldWrite).resolves.toBe(false);

    await expect(cache.read(baseKey)).resolves.toBeNull();
    await expect(cache.read(currentKey)).resolves.toMatchObject({ value: { rows: ['current'] } });
    expect(await backend.records()).toHaveLength(1);
  });

  it('physically removes malformed persistent records instead of trusting TypeScript types', async () => {
    const backend = new InMemoryDisplayCacheBackend();
    await backend.put({ cacheKey: 'corrupt-record', lookupKey: 'corrupt-lookup' } as DisplayCacheRecord<unknown>);
    const cache = new IndexedDisplayCache(backend);

    await cache.reconcile(baseKey.installation, baseKey.userId, {
      sources: { generation: 4, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 4 },
      workshop: { generation: 0, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 0 },
      hive: { generation: 0, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 0 },
    });

    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });

  it('rejects records whose persisted cache or lookup identity disagrees with the embedded key', async () => {
    const backend = new InMemoryDisplayCacheBackend();
    const cache = new IndexedDisplayCache(backend);
    await cache.write(baseKey, { rows: ['valid'] });
    const record = await backend.get(displayCacheKey(baseKey));
    expect(record).not.toBeNull();
    await backend.clear();
    await backend.put({ ...record!, lookupKey: 'corrupt-lookup' });

    await expect(cache.read(baseKey)).resolves.toBeNull();
    expect(await cache.stats()).toEqual({ records: 0, bytes: 0 });
  });
});
