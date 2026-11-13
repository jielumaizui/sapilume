import { expect, test } from '@playwright/test';
import type { DisplayCacheKey, DisplayCacheRecord } from '../../apps/control-center/src/display-cache/display-cache-contract';
import type * as Owner from '../../apps/control-center/src/display-cache/indexed-display-cache';
import type * as Policy from '../../apps/control-center/src/display-cache/display-cache-policy';
import { displayCacheBrowserSource } from './display-cache-browser-fixture';

declare global {
  interface Window {
    metadataFixture: {
      module: typeof Owner & typeof Policy;
      backend: Owner.IndexedDbDisplayCacheBackend;
      cache: Owner.IndexedDisplayCache;
      key: DisplayCacheKey;
      descriptor: Policy.DisplayCacheCondition['snapshot'];
      make(patch?: Partial<DisplayCacheKey>, bytes?: number, access?: number, expires?: number): DisplayCacheRecord<unknown>;
      initialize(): Promise<number>;
      physical(action: (transaction: IDBTransaction) => void): Promise<void>;
      snapshot(): Promise<{ records: unknown[]; latest: unknown[] }>;
    };
  }
}
const origin = 'http://127.0.0.1:45875';
test.beforeEach(async ({ context, page }) => {
  await context.route(`${origin}/**`, (route) =>
    route.fulfill(
      route.request().url().endsWith('/cache.js')
        ? { contentType: 'text/javascript', body: displayCacheBrowserSource }
        : { contentType: 'text/html', body: '<!doctype html><title>Isolated cache metadata</title>' },
    ),
  );
  await page.goto(origin);
  await page.evaluate(async (url) => {
    const module: typeof Owner & typeof Policy = await import(url);
    const backend = new module.IndexedDbDisplayCacheBackend();
    const cache = new module.IndexedDisplayCache(backend, () => 1000);
    const key: DisplayCacheKey = {
      installation: 'i',
      userId: 'u',
      sessionId: 's',
      space: 'sources',
      queryKey: 'q',
      generation: 2,
      permissionGeneration: 1,
      deletionGeneration: 0,
      schemaVersion: 1,
      watermark: 2,
      layoutVersion: null,
    };
    const d = { generation: 2, permissionGeneration: 1, deletionGeneration: 0, schemaVersion: 1, watermark: 2 };
    const descriptor = { installation: 'i', userId: 'u', sessionId: 's', descriptors: { sources: d, workshop: d, hive: d } };
    const physical = (action: (transaction: IDBTransaction) => void) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('sapilume-display-cache');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction(['records', 'latest'], 'readwrite');
          transaction.oncomplete = () => {
            db.close();
            resolve();
          };
          transaction.onabort = () => {
            db.close();
            reject(transaction.error);
          };
          action(transaction);
        };
      });
    window.metadataFixture = {
      module,
      backend,
      cache,
      key,
      descriptor,
      physical,
      make(patch = {}, byteSize = 18, lastAccessedAtMs = 12, expiresAtMs = 9999) {
        const next = { ...key, ...patch };
        return {
          key: next,
          cacheKey: module.displayCacheKey(next),
          lookupKey: module.displayCacheLookupKey(next),
          value: { fixture: 'safe' },
          byteSize,
          storedAtMs: 10,
          lastAccessedAtMs,
          expiresAtMs,
        };
      },
      async initialize() {
        const version = await cache.reconcile('i', 'u', 's', descriptor.descriptors, await cache.version());
        if (version === null) throw new Error('Fixture adoption failed');
        return version;
      },
      async snapshot() {
        let records!: IDBRequest, latest!: IDBRequest;
        await physical((transaction) => {
          records = transaction.objectStore('records').getAll();
          latest = transaction.objectStore('latest').getAll();
        });
        return { records: records.result, latest: latest.result };
      },
    };
  }, `${origin}/cache.js`);
});

test('uses only two stores and key metadata for every maintenance operation; public null and long keys round trip', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture,
      { backend, cache, module, key } = f;
    let version = await f.initialize();
    const queries = ['a', 'ä', 'z', '🧠'.repeat(32768)];
    for (const queryKey of queries) {
      if (!(await cache.write({ ...key, queryKey }, { queryKey }, version))) throw new Error('Write rejected');
    }
    const raw = await f.snapshot();
    const read = await cache.read<{ queryKey: string }>({ ...key, queryKey: queries[3]! });
    const latest = await backend.latest(module.displayCacheLookupKey(key));
    const originalGet = IDBObjectStore.prototype.get,
      originalGetAll = IDBObjectStore.prototype.getAll;
    const originalCursor = IDBObjectStore.prototype.openCursor,
      originalIndexCursor = IDBIndex.prototype.openCursor;
    let bodyReads = 0;
    IDBObjectStore.prototype.get = function (...args) {
      if (this.name === 'records') bodyReads++;
      return originalGet.apply(this, args);
    };
    IDBObjectStore.prototype.getAll = function (...args) {
      if (this.name === 'records') bodyReads++;
      return originalGetAll.apply(this, args);
    };
    IDBObjectStore.prototype.openCursor = function (...args) {
      if (this.name === 'records') bodyReads++;
      return originalCursor.apply(this, args);
    };
    IDBIndex.prototype.openCursor = function (...args) {
      if (this.objectStore.name === 'records') bodyReads++;
      return originalIndexCursor.apply(this, args);
    };
    let metadata: Awaited<ReturnType<typeof backend.metadata>>;
    try {
      await cache.write(key, 'sentinel', version);
      version = (await cache.reconcile('i', 'u', 's', f.descriptor!.descriptors, version))!;
      metadata = await backend.metadata();
      await cache.stats();
      await cache.purge({ installation: 'i', userId: 'u', sessionId: 'other' });
      await backend.evict(true);
    } finally {
      IDBObjectStore.prototype.get = originalGet;
      IDBObjectStore.prototype.getAll = originalGetAll;
      IDBObjectStore.prototype.openCursor = originalCursor;
      IDBIndex.prototype.openCursor = originalIndexCursor;
    }
    return { bodyReads, metadata, raw, read, latest, queryBytes: new TextEncoder().encode(queries[3]).byteLength };
  });
  expect(result.bodyReads).toBe(0);
  expect(result.queryBytes).toBe(131072);
  expect(result.metadata).toHaveLength(5);
  expect(result.metadata.every((row) => row.key.layoutVersion === null && !('value' in row))).toBe(true);
  expect(result.raw.records).toHaveLength(4);
  expect(result.raw.records.every((row) => (row as DisplayCacheRecord<unknown>).key.layoutVersion === 0)).toBe(true);
  expect(result.read?.key.layoutVersion).toBeNull();
  expect(result.read?.value.queryKey).toBe('🧠'.repeat(32768));
  expect(result.latest).toBeNull();
});

for (const corruption of ['missing', 'unsafe', 'primary-key', 'lookup'] as const) {
  for (const operation of ['put', 'reconcile', 'stats', 'purge', 'evict'] as const) {
    test(`repairs ${corruption} metadata during ${operation} without condition ABA or descriptor adoption`, async ({ page }) => {
      const result = await page.evaluate(
        async ({ corruption, operation }) => {
          const f = window.metadataFixture,
            { backend, cache, module } = f;
          const version = await f.initialize();
          const valid = f.make(),
            dirty = structuredClone(valid);
          const raw = { ...dirty, key: { ...dirty.key, layoutVersion: 0 } };
          if (corruption === 'missing') Reflect.deleteProperty(raw.key, 'watermark');
          if (corruption === 'unsafe') raw.byteSize = Number.MAX_SAFE_INTEGER + 1;
          if (corruption === 'primary-key') raw.cacheKey = 'invalid-primary';
          if (corruption === 'lookup') raw.lookupKey = 'invalid-lookup';
          await f.physical((t) => {
            t.objectStore('records').put(raw);
            t.objectStore('latest').put({ lookupKey: raw.lookupKey, cacheKey: raw.cacheKey });
          });
          const original = (await f.snapshot()).latest.find((row) => (row as { lookupKey: string }).lookupKey === module.CACHE_CONDITION_KEY);
          let outcome: unknown;
          if (operation === 'put') outcome = await backend.put(valid, version);
          else if (operation === 'reconcile') outcome = await backend.reconcile('i', 'u', 'new-session', f.descriptor!.descriptors, 1000, version);
          else if (operation === 'stats') outcome = await cache.stats();
          else if (operation === 'purge') await backend.purge({ installation: 'i', userId: 'u', sessionId: 's' });
          else await backend.evict(false);
          return { original, outcome, after: await f.snapshot(), version, next: await backend.version(), stale: await backend.put(valid, version) };
        },
        { corruption, operation },
      );
      expect(result.next).toBe(result.version + 1);
      expect(result.stale).toBe(false);
      expect(result.after).toEqual({ records: [], latest: [{ ...(result.original as object), version: result.next }] });
      if (operation === 'put') expect(result.outcome).toBe(false);
      if (operation === 'reconcile') expect(result.outcome).toBeNull();
      if (operation === 'stats') expect(result.outcome).toEqual({ records: 0, bytes: 0 });
    });
  }
}

for (const version of [-1, Number.MAX_SAFE_INTEGER]) {
  test(`dirty repair preserves all data on invalid/exhausted condition ${version}`, async ({ page }) => {
    const result = await page.evaluate(async (version) => {
      const f = window.metadataFixture;
      await f.initialize();
      await f.physical((t) => {
        t.objectStore('records').put({ cacheKey: 'missing-fields' });
        t.objectStore('latest').put({ lookupKey: f.module.CACHE_CONDITION_KEY, kind: 'DISPLAY_CACHE_CONDITION', version, snapshot: f.descriptor });
      });
      const before = await f.snapshot();
      let failure = '';
      try {
        await f.cache.stats();
      } catch (error) {
        failure = String(error);
      }
      return { before, after: await f.snapshot(), failure };
    }, version);
    expect(result.failure).toBe(version === Number.MAX_SAFE_INTEGER ? 'Error: DISPLAY_CACHE_VERSION_EXHAUSTED' : 'Error: DISPLAY_CACHE_CONDITION_INVALID');
    expect(result.after).toEqual(result.before);
  });
}

test('put preserves cross-session predicate, TTL and latest pointer CAS', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture,
      { backend, cache } = f;
    const version = await f.initialize();
    const old = f.make({ queryKey: 'old', sessionId: 'other', generation: 1 });
    const retained = f.make({ queryKey: 'retained', sessionId: 'other' });
    const otherSpace = f.make({ queryKey: 'other-space', space: 'workshop', generation: 1 });
    const expired = f.make({ queryKey: 'pointer', layoutVersion: 1 }, 18, 12, 999);
    const current = f.make({ queryKey: 'pointer', layoutVersion: 2 });
    await f.physical((t) => {
      for (const row of [old, retained, otherSpace, expired, current]) {
        t.objectStore('records').put({ ...row, key: { ...row.key, layoutVersion: row.key.layoutVersion ?? 0 } });
        t.objectStore('latest').put({ lookupKey: row.lookupKey, cacheKey: row.cacheKey });
      }
    });
    const stored = await cache.write(f.key, 'fresh', version);
    return {
      stored,
      rows: (await backend.metadata()).map((r) => r.key.queryKey),
      pointer: await backend.latest(current.lookupKey),
      current,
      old: await backend.get(old.cacheKey),
      expired: await backend.get(expired.cacheKey),
    };
  });
  expect(result.stored).toBe(true);
  expect(result.rows.sort()).toEqual(['other-space', 'pointer', 'q', 'retained']);
  expect(result.old).toBeNull();
  expect(result.expired).toBeNull();
  expect(result.pointer).toEqual(result.current);
});

for (const sizes of [
  [10, 10, 10, 90],
  [90, 10, 10, 10],
  [10, 10, 10, 10],
]) {
  test(`LRU localeCompare and force count/byte AND: ${sizes.join(',')}`, async ({ page }) => {
    const result = await page.evaluate(async (sizes) => {
      const f = window.metadataFixture;
      await f.initialize();
      const rows = ['z', 'ä', 'a', 'b'].map((queryKey, i) => f.make({ queryKey }, sizes[i]!));
      const ordered = rows.slice().sort((a, b) => a.cacheKey.localeCompare(b.cacheKey));
      let bytes = rows.reduce((n, r) => n + r.byteSize, 0),
        count = rows.length;
      const targetBytes = Math.floor(bytes / 2),
        targetCount = Math.floor(count / 2);
      const expected = ordered.slice();
      while (count > targetCount || bytes > targetBytes) {
        const removed = expected.shift()!;
        count--;
        bytes -= removed.byteSize;
      }
      await f.physical((t) => {
        for (const r of rows) {
          t.objectStore('records').put({ ...r, key: { ...r.key, layoutVersion: 0 } });
          t.objectStore('latest').put({ lookupKey: r.lookupKey, cacheKey: r.cacheKey });
        }
      });
      await f.backend.evict(true);
      return {
        expected: expected.map((r) => r.cacheKey).sort(),
        actual: (await f.backend.metadata()).map((r) => r.cacheKey).sort(),
        stats: await f.cache.stats(),
        count,
        bytes,
      };
    }, sizes);
    expect(result.actual).toEqual(result.expected);
    expect(result.stats).toEqual({ records: result.count, bytes: result.bytes });
  });
}

test('blocked v4 upgrade closes late connection, discards rebuildable data and retries with exactly two stores', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('sapilume-display-cache', 4);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('records', { keyPath: 'cacheKey' }).put({ cacheKey: 'old', value: 'old' });
        r.result.createObjectStore('latest', { keyPath: 'lookupKey' });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    let changed = false;
    old.onversionchange = () => {
      changed = true;
    };
    let blocked = '';
    try {
      await f.backend.version();
    } catch (error) {
      blocked = String(error);
    }
    old.close();
    const version = await f.backend.version();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('sapilume-display-cache');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const stores = [...db.objectStoreNames],
      indexes = [...db.transaction('records').objectStore('records').indexNames];
    const keyPath = db.transaction('records').objectStore('records').index('maintenanceMetadata').keyPath;
    db.close();
    const olderError = await new Promise<string>((resolve) => {
      const r = indexedDB.open('sapilume-display-cache', 4);
      r.onerror = () => resolve(r.error!.name);
      r.onsuccess = () => {
        r.result.close();
        resolve('unexpected');
      };
    });
    return { changed, blocked, version, stores, indexes, keyPath, olderError, stats: await f.cache.stats() };
  });
  expect(result.changed).toBe(true);
  expect(result.blocked).toContain('DISPLAY_CACHE_OPEN_BLOCKED');
  expect(result.version).toBe(1);
  expect(result.stores).toEqual(['latest', 'records']);
  expect(result.indexes).toEqual(['maintenanceMetadata']);
  expect(result.keyPath).toHaveLength(16);
  expect(result.olderError).toBe('VersionError');
  expect(result.stats).toEqual({ records: 0, bytes: 0 });
});

test('versionchange closes the current owner and old client cannot downgrade a newer database', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    await f.initialize();
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('sapilume-display-cache', 6);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    let failure = '';
    try {
      await f.backend.version();
    } catch (error) {
      failure = (error as Error).name;
    }
    const version = upgraded.version;
    upgraded.close();
    return { failure, version };
  });
  expect(result).toEqual({ failure: 'VersionError', version: 6 });
});

test('cross-connection purge rejects admitted stale writes and positive layout survives touch/reopen', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    const version = await f.initialize();
    const key = { ...f.key, layoutVersion: 7 };
    await f.cache.write(key, 'positive-layout', version);
    const second = new f.module.IndexedDbDisplayCacheBackend();
    const before = await second.latest(f.module.displayCacheLookupKey(key));
    const touched = await second.touch(f.module.displayCacheKey(key), 2000);
    await second.purge({ installation: 'i', userId: 'u', sessionId: 's' });
    const stored = await f.cache.write(key, 'late', version);
    const adopted = await f.cache.reconcile('i', 'u', 's', f.descriptor!.descriptors, version);
    return { before, touched, stored, adopted, stats: await f.cache.stats(), next: await second.version(), version };
  });
  expect(result.before).toMatchObject({ key: { layoutVersion: 7 }, value: 'positive-layout' });
  expect(result.touched).toMatchObject({ key: { layoutVersion: 7 }, lastAccessedAtMs: 2000 });
  expect(result.next).toBe(result.version + 1);
  expect(result.stored).toBe(false);
  expect(result.adopted).toBeNull();
  expect(result.stats).toEqual({ records: 0, bytes: 0 });
});

test('missing compound index repairs in the original two-store transaction', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open('sapilume-display-cache', 5);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('records', { keyPath: 'cacheKey' }).put({ cacheKey: 'unindexed' });
        const latest = r.result.createObjectStore('latest', { keyPath: 'lookupKey' });
        latest.put({ ...f.module.INITIAL_CACHE_CONDITION, version: 9, snapshot: f.descriptor });
        latest.put({ lookupKey: 'unindexed', cacheKey: 'unindexed' });
      };
      r.onsuccess = () => {
        r.result.close();
        resolve();
      };
      r.onerror = () => reject(r.error);
    });
    return { stats: await f.cache.stats(), snapshot: await f.snapshot(), descriptor: f.descriptor };
  });
  expect(result.stats).toEqual({ records: 0, bytes: 0 });
  expect(result.snapshot.records).toEqual([]);
  expect(result.snapshot.latest).toHaveLength(1);
  expect(result.snapshot.latest[0]).toMatchObject({ version: 10, snapshot: result.descriptor });
});

for (const limit of ['records', 'bytes'] as const) {
  test(`native metadata eviction preserves original high/low ${limit} thresholds`, async ({ page }) => {
    const result = await page.evaluate(async (limit) => {
      const f = window.metadataFixture;
      const version = await f.initialize();
      const count = limit === 'records' ? 1537 : 49;
      const value = limit === 'records' ? { fixture: 'safe' } : 'x'.repeat(1024 * 1024 - 2);
      const byteSize = new TextEncoder().encode(JSON.stringify(value)).byteLength;
      await f.physical((t) => {
        for (let i = 0; i < count; i++) {
          const r = f.make({ queryKey: String(i).padStart(4, '0'), space: 'hive' }, byteSize, i);
          t.objectStore('records').put({ ...r, value, key: { ...r.key, layoutVersion: 0 } });
          t.objectStore('latest').put({ lookupKey: r.lookupKey, cacheKey: r.cacheKey });
        }
      });
      const before = await f.cache.stats();
      await f.backend.evict(false);
      return { before, after: await f.cache.stats(), version, next: await f.backend.version(), byteSize };
    }, limit);
    expect(result.next).toBe(result.version + 1);
    expect(result.before.records).toBe(limit === 'records' ? 1537 : 49);
    const count = limit === 'records' ? 1024 : 32;
    expect(result.after).toEqual({ records: count, bytes: count * result.byteSize });
  });
}

test('dirty cleanup cancellation before queued condition callback rolls back every body and pointer', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    const version = await f.initialize();
    await f.physical((t) => {
      t.objectStore('records').put({ cacheKey: 'dirty' });
      t.objectStore('latest').put({ lookupKey: 'dirty', cacheKey: 'dirty' });
    });
    const before = await f.snapshot(),
      controller = new AbortController();
    const originalGet = IDBObjectStore.prototype.get,
      originalClear = IDBObjectStore.prototype.clear;
    let conditionReads = 0,
      clearsAfterAbort = 0;
    IDBObjectStore.prototype.get = function (...args) {
      const request = originalGet.apply(this, args);
      if (this.name === 'latest' && args[0] === f.module.CACHE_CONDITION_KEY && ++conditionReads === 2)
        request.addEventListener('success', () => controller.abort(), { once: true });
      return request;
    };
    IDBObjectStore.prototype.clear = function () {
      if (controller.signal.aborted) clearsAfterAbort++;
      return originalClear.call(this);
    };
    let failure = '';
    try {
      await f.backend.put(f.make(), version, controller.signal);
    } catch (error) {
      failure = (error as Error).name;
    } finally {
      IDBObjectStore.prototype.get = originalGet;
      IDBObjectStore.prototype.clear = originalClear;
    }
    return { failure, conditionReads, clearsAfterAbort, before, after: await f.snapshot() };
  });
  expect(errors).toEqual([]);
  expect(result).toMatchObject({ failure: 'AbortError', conditionReads: 2, clearsAfterAbort: 0 });
  expect(result.after).toEqual(result.before);
});

test('corruption between exact get and access touch settles and removes the invalid row', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    const version = await f.initialize();
    await f.cache.write(f.key, 'retained', version);
    const get = f.backend.get.bind(f.backend);
    f.backend.get = async function <T>(key: string, signal?: AbortSignal) {
      const current = await get<T>(key, signal);
      await f.physical((t) => {
        t.objectStore('records').put({ cacheKey: key, lookupKey: current!.lookupKey, value: 'corrupt' });
      });
      return current;
    };
    const record = await f.cache.read(f.key);
    return { record, snapshot: await f.snapshot() };
  });
  expect(errors).toEqual([]);
  expect(result.record).toBeNull();
  expect(result.snapshot.records).toEqual([]);
  expect(result.snapshot.latest).toHaveLength(1);
});

test('open timeout returns unavailable and closes a late native success before a normal retry', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture,
      originalOpen = indexedDB.open.bind(indexedDB),
      originalClose = IDBDatabase.prototype.close;
    let closes = 0;
    IDBDatabase.prototype.close = function () {
      closes++;
      return originalClose.call(this);
    };
    indexedDB.open = function (...args) {
      const request = originalOpen(...args);
      Object.defineProperty(request, 'onsuccess', {
        set(handler) {
          request.addEventListener('success', (event) => setTimeout(() => handler.call(request, event), 350), { once: true });
        },
      });
      return request;
    };
    let failure = '';
    try {
      await f.backend.version();
    } catch (error) {
      failure = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    indexedDB.open = originalOpen;
    IDBDatabase.prototype.close = originalClose;
    return { failure, closes, version: await f.backend.version() };
  });
  expect(result).toEqual({ failure: 'Error: DISPLAY_CACHE_OPEN_TIMEOUT', closes: 1, version: 1 });
});

test('replacing an expired lookup preserves the newly committed latest pointer', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const f = window.metadataFixture;
    const version = await f.initialize();
    const expired = f.make({}, 18, 12, 999);
    await f.physical((t) => {
      t.objectStore('records').put({ ...expired, key: { ...expired.key, layoutVersion: 0 } });
      t.objectStore('latest').put({ lookupKey: expired.lookupKey, cacheKey: expired.cacheKey });
    });
    const stored = await f.cache.write(f.key, 'fresh', version);
    return { stored, exact: await f.backend.get(expired.cacheKey), latest: await f.backend.latest(expired.lookupKey) };
  });
  expect(result.stored).toBe(true);
  expect(result.exact).toMatchObject({ value: 'fresh' });
  expect(result.latest).toEqual(result.exact);
});
