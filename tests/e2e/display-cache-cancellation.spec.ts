import { expect, type Page, test } from '@playwright/test';
import type { DisplayCacheKey, DisplayCacheRecord } from '../../apps/control-center/src/display-cache/display-cache-contract';
import type { IndexedDbDisplayCacheBackend, IndexedDisplayCache } from '../../apps/control-center/src/display-cache/indexed-display-cache';
import { displayCacheBrowserSource } from './display-cache-browser-fixture';

declare global {
  interface Window {
    cancellationCache: {
      backend: IndexedDbDisplayCacheBackend;
      cache: IndexedDisplayCache;
      version: number;
      record: DisplayCacheRecord<unknown>;
      snapshot(): Promise<{ records: unknown[]; latest: unknown[] }>;
    };
  }
}

const origin = 'http://127.0.0.1:45874';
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

const quotaTestTitle = 'native quota abort rolls records and latest back without a committed outcome';

test.beforeEach(async ({ context, page }, testInfo) => {
  await context.route(`${origin}/**`, (route) =>
    route.fulfill(
      route.request().url().endsWith('/cache.js')
        ? { contentType: 'text/javascript', body: displayCacheBrowserSource }
        : { contentType: 'text/html', body: '<!doctype html><title>Isolated cache cancellation</title>' },
    ),
  );
  await page.goto(origin);
  if (testInfo.title !== quotaTestTitle) await initializeCache(page);
});

async function initializeCache(page: Page) {
  await page.evaluate(
    async ({ url, key }) => {
      const module = await import(url);
      const backend: IndexedDbDisplayCacheBackend = new module.IndexedDbDisplayCacheBackend();
      const cache: IndexedDisplayCache = new module.IndexedDisplayCache(backend);
      const descriptor = { generation: 1, permissionGeneration: 1, deletionGeneration: 0, schemaVersion: 1, watermark: 1 };
      const version = await cache.reconcile(
        key.installation,
        key.userId,
        key.sessionId,
        { sources: descriptor, workshop: descriptor, hive: descriptor },
        await cache.version(),
      );
      if (version === null || !(await cache.write(key, { cells: ['retained'] }, version))) throw new Error('Fixture adoption failed');
      window.cancellationCache = {
        backend,
        cache,
        version,
        record: (await backend.get(module.displayCacheKey(key)))!,
        snapshot: () =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open('sapilume-display-cache');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result,
                transaction = db.transaction(['records', 'latest'], 'readonly');
              const records = transaction.objectStore('records').getAll(),
                latest = transaction.objectStore('latest').getAll();
              transaction.oncomplete = () => {
                db.close();
                resolve({ records: records.result, latest: latest.result });
              };
              transaction.onabort = () => {
                db.close();
                reject(transaction.error);
              };
            };
          }),
      };
    },
    { url: `${origin}/cache.js`, key },
  );
}

for (const mode of ['signal', 'native-abort-then-signal', 'commit-then-signal'] as const) {
  test(`native put settles only at its terminal event: ${mode}`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const result = await page.evaluate(async (mode) => {
      const { backend, version, record, snapshot } = window.cancellationCache;
      const before = await snapshot();
      const controller = new AbortController(),
        events: string[] = [];
      const originalPut = IDBObjectStore.prototype.put;
      const originalTransaction = IDBDatabase.prototype.transaction;
      const originalAbort = IDBTransaction.prototype.abort;
      let armed = true,
        invalidState = 0;
      IDBTransaction.prototype.abort = function () {
        try {
          return originalAbort.call(this);
        } catch (error) {
          if (error instanceof DOMException && error.name === 'InvalidStateError') invalidState += 1;
          throw error;
        }
      };
      IDBDatabase.prototype.transaction = function (...args) {
        const transaction = originalTransaction.apply(this, args);
        if (armed && transaction.mode === 'readwrite') {
          transaction.addEventListener('complete', () => {
            events.push('complete');
            if (mode === 'commit-then-signal') {
              controller.abort();
              controller.abort();
            }
          });
          transaction.addEventListener('abort', () => events.push('abort'));
        }
        return transaction;
      };
      IDBObjectStore.prototype.put = function (...args) {
        const request = originalPut.apply(this, args);
        if (armed && this.name === 'records') {
          armed = false;
          const transaction = this.transaction;
          request.addEventListener(
            'success',
            () => {
              if (mode === 'commit-then-signal') return;
              if (mode === 'native-abort-then-signal') transaction.abort();
              controller.abort();
              controller.abort();
            },
            { once: true },
          );
        }
        return request;
      };
      let outcome: boolean | string;
      try {
        outcome = await backend.put({ ...record, value: { cells: ['new'] } }, version, controller.signal);
        events.push('resolved');
      } catch (error) {
        outcome = error instanceof Error ? error.name : String(error);
        events.push('rejected');
      } finally {
        IDBObjectStore.prototype.put = originalPut;
        IDBDatabase.prototype.transaction = originalTransaction;
        IDBTransaction.prototype.abort = originalAbort;
      }
      return { outcome, events, invalidState, before, after: await snapshot() };
    }, mode);
    expect(pageErrors).toEqual([]);
    if (mode === 'commit-then-signal') {
      expect(result.outcome).toBe(true);
      expect(result.events).toEqual(['complete', 'resolved']);
      expect(result.invalidState).toBeGreaterThan(0);
      expect(result.after.records).toHaveLength(1);
      expect(result.after.records[0]).toMatchObject({ value: { cells: ['new'] } });
      expect(result.after.latest).toEqual(result.before.latest);
    } else {
      expect(result.outcome).toBe('AbortError');
      expect(result.events).toEqual(['abort', 'rejected']);
      expect(result.after).toEqual(result.before);
      if (mode === 'native-abort-then-signal') expect(result.invalidState).toBeGreaterThan(0);
    }
  });
}

for (const operation of ['version', 'get', 'latest', 'touch', 'reconcile', 'evict', 'delete', 'clear'] as const) {
  test(`native ${operation} cancels queued callbacks and settles at abort with complete storage rollback`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const result = await page.evaluate(async (operation) => {
      const { backend, version, record, snapshot } = window.cancellationCache;
      const before = await snapshot();
      const controller = new AbortController(),
        events: string[] = [];
      const originalGet = IDBObjectStore.prototype.get,
        originalKeyCursor = IDBIndex.prototype.openKeyCursor,
        originalPut = IDBObjectStore.prototype.put,
        originalTransaction = IDBDatabase.prototype.transaction;
      let cancelled = false,
        requestsAfterCancellation = 0,
        transactions = 0;
      const observe = (request: IDBRequest, cancelHere: boolean) => {
        if (controller.signal.aborted) requestsAfterCancellation += 1;
        if (!cancelHere) return request;
        request.addEventListener(
          'success',
          () => {
            if (cancelled) return;
            cancelled = true;
            events.push('request-success');
            controller.abort();
            controller.abort();
          },
          { once: true },
        );
        return request;
      };
      IDBDatabase.prototype.transaction = function (...args) {
        transactions += 1;
        const transaction = originalTransaction.apply(this, args);
        transaction.addEventListener('abort', () => events.push('abort'));
        transaction.addEventListener('complete', () => events.push('complete'));
        return transaction;
      };
      IDBObjectStore.prototype.get = function (...args) {
        return observe(originalGet.apply(this, args), operation !== 'reconcile');
      };
      IDBIndex.prototype.openKeyCursor = function (...args) {
        return observe(originalKeyCursor.apply(this, args), operation === 'evict');
      };
      IDBObjectStore.prototype.put = function (...args) {
        return observe(originalPut.apply(this, args), operation === 'reconcile' && this.name === 'latest');
      };
      let outcome = 'unexpected success';
      try {
        const signal = controller.signal;
        const descriptor = { generation: 2, permissionGeneration: 2, deletionGeneration: 1, schemaVersion: 1, watermark: 2 };
        switch (operation) {
          case 'version':
            await backend.version(signal);
            break;
          case 'get':
            await backend.get(record.cacheKey, signal);
            break;
          case 'latest':
            await backend.latest(record.lookupKey, signal);
            break;
          case 'touch':
            await backend.touch(record.cacheKey, record.lastAccessedAtMs + 1, signal);
            break;
          case 'reconcile':
            await backend.reconcile(
              record.key.installation,
              record.key.userId,
              record.key.sessionId,
              { sources: descriptor, workshop: descriptor, hive: descriptor },
              Date.now(),
              version,
              signal,
            );
            break;
          case 'evict':
            await backend.evict(true, signal);
            break;
          case 'delete':
            await backend.delete([record.cacheKey], signal);
            break;
          case 'clear':
            await backend.clear(signal);
            break;
        }
        events.push('resolved');
      } catch (error) {
        outcome = error instanceof Error ? error.name : String(error);
        events.push('rejected');
      } finally {
        IDBObjectStore.prototype.get = originalGet;
        IDBIndex.prototype.openKeyCursor = originalKeyCursor;
        IDBObjectStore.prototype.put = originalPut;
        IDBDatabase.prototype.transaction = originalTransaction;
      }
      return { outcome, events, requestsAfterCancellation, transactions, before, after: await snapshot() };
    }, operation);
    expect(pageErrors).toEqual([]);
    expect(result).toMatchObject({ outcome: 'AbortError', events: ['request-success', 'abort', 'rejected'], requestsAfterCancellation: 0, transactions: 1 });
    expect(result.after).toEqual(result.before);
  });
}

for (const operation of ['put-pointer', 'reconcile-pointer', 'evict-pointer', 'evict-condition'] as const) {
  test(`native queued maintenance callback stops after cancellation: ${operation}`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const result = await page.evaluate(async (operation) => {
      const { backend, version, record, snapshot } = window.cancellationCache;
      const before = await snapshot();
      const controller = new AbortController();
      const events: string[] = [];
      const originalGet = IDBObjectStore.prototype.get;
      const originalPut = IDBObjectStore.prototype.put;
      const originalDelete = IDBObjectStore.prototype.delete;
      const originalTransaction = IDBDatabase.prototype.transaction;
      let cancelled = false;
      let writesAfterCancellation = 0;
      IDBDatabase.prototype.transaction = function (...args) {
        const transaction = originalTransaction.apply(this, args);
        transaction.addEventListener('abort', () => events.push('abort'));
        transaction.addEventListener('complete', () => events.push('complete'));
        return transaction;
      };
      IDBObjectStore.prototype.get = function (...args) {
        const request = originalGet.apply(this, args);
        const target = operation === 'evict-condition' ? '\u0000sapilume-display-cache-condition' : record.lookupKey;
        if (this.name === 'latest' && args[0] === target) {
          request.addEventListener(
            'success',
            () => {
              if (cancelled) return;
              cancelled = true;
              events.push('maintenance-request-success');
              controller.abort();
            },
            { once: true },
          );
        }
        return request;
      };
      IDBObjectStore.prototype.put = function (...args) {
        if (controller.signal.aborted) writesAfterCancellation += 1;
        return originalPut.apply(this, args);
      };
      IDBObjectStore.prototype.delete = function (...args) {
        if (controller.signal.aborted) writesAfterCancellation += 1;
        return originalDelete.apply(this, args);
      };
      let outcome = 'unexpected success';
      try {
        if (operation === 'put-pointer') {
          await backend.put({ ...record, storedAtMs: record.expiresAtMs + 1, expiresAtMs: record.expiresAtMs + 10_000 }, version, controller.signal);
        } else if (operation === 'reconcile-pointer') {
          const descriptor = { generation: 2, permissionGeneration: 2, deletionGeneration: 1, schemaVersion: 1, watermark: 2 };
          await backend.reconcile(
            record.key.installation,
            record.key.userId,
            record.key.sessionId,
            { sources: descriptor, workshop: descriptor, hive: descriptor },
            Date.now(),
            version,
            controller.signal,
          );
        } else {
          await backend.evict(true, controller.signal);
        }
        events.push('resolved');
      } catch (error) {
        outcome = error instanceof Error ? error.name : String(error);
        events.push('rejected');
      } finally {
        IDBObjectStore.prototype.get = originalGet;
        IDBObjectStore.prototype.put = originalPut;
        IDBObjectStore.prototype.delete = originalDelete;
        IDBDatabase.prototype.transaction = originalTransaction;
      }
      return { outcome, events, writesAfterCancellation, before, after: await snapshot() };
    }, operation);
    expect(pageErrors).toEqual([]);
    expect(result).toMatchObject({ outcome: 'AbortError', events: ['maintenance-request-success', 'abort', 'rejected'], writesAfterCancellation: 0 });
    expect(result.after).toEqual(result.before);
  });
}

test('cancellation after native open does not create a new transaction', async ({ page }) => {
  const result = await page.evaluate(async (url) => {
    const module = await import(url);
    const backend: IndexedDbDisplayCacheBackend = new module.IndexedDbDisplayCacheBackend();
    const controller = new AbortController();
    const originalOpen = indexedDB.open.bind(indexedDB),
      originalTransaction = IDBDatabase.prototype.transaction;
    let transactions = 0;
    indexedDB.open = (...args) => {
      const request = originalOpen(...args);
      request.addEventListener('success', () => controller.abort(), { once: true });
      return request;
    };
    IDBDatabase.prototype.transaction = function (...args) {
      transactions += 1;
      return originalTransaction.apply(this, args);
    };
    let outcome = 'unexpected success';
    try {
      await backend.version(controller.signal);
    } catch (error) {
      outcome = error instanceof Error ? error.name : String(error);
    } finally {
      indexedDB.open = originalOpen;
      IDBDatabase.prototype.transaction = originalTransaction;
    }
    return { transactions, outcome };
  }, `${origin}/cache.js`);
  expect(result).toEqual({ transactions: 0, outcome: 'AbortError' });
});

test(quotaTestTitle, async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  try {
    // Bound Chromium's initial space reservation before the setup write. A zero
    // quota means unlimited space in GetBucketSpaceRemaining, so use one byte.
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1024 * 1024 });
    await initializeCache(page);
    const before = await page.evaluate(() => window.cancellationCache.snapshot());
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    const quota = await cdp.send('Storage.getUsageAndQuota', { origin });
    console.log(JSON.stringify({ nativeQuotaBeforeWrite: quota }));
    expect(quota.overrideActive).toBe(true);
    expect(quota.quota).toBe(1);
    const result = await page.evaluate(async (url) => {
      const { backend: originalBackend, record, version } = window.cancellationCache;
      // Drop the setup connection before checking a new native writer against
      // the imposed quota. The bounded body stays below the Hive 2 MiB limit.
      const opened = Reflect.get(originalBackend, 'dbPromise') as Promise<IDBDatabase>;
      (await opened).close();
      const module = await import(url);
      const backend: IndexedDbDisplayCacheBackend = new module.IndexedDbDisplayCacheBackend();
      const chunks: string[] = [];
      for (let index = 0; index < 15; index += 1) {
        const bytes = crypto.getRandomValues(new Uint8Array(64 * 1024));
        chunks.push(Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''));
      }
      const value = chunks.join('');
      const originalTransaction = IDBDatabase.prototype.transaction;
      const nativeOutcome: string[] = [];
      IDBDatabase.prototype.transaction = function (...args) {
        const transaction = originalTransaction.apply(this, args);
        if (transaction.mode === 'readwrite') {
          transaction.addEventListener('complete', () => nativeOutcome.push('complete'));
          transaction.addEventListener('abort', () => nativeOutcome.push('abort'));
        }
        return transaction;
      };
      try {
        const stored = await backend.put({ ...record, value, byteSize: value.length }, version);
        const persisted = await backend.get<string>(record.cacheKey);
        return { stored, nativeOutcome, bodyCommitted: persisted?.value === value };
      } catch (error) {
        return { error: error instanceof Error ? error.name : String(error), nativeOutcome };
      } finally {
        IDBDatabase.prototype.transaction = originalTransaction;
      }
    }, `${origin}/cache.js`);
    if ('stored' in result && result.stored === true && result.bodyCommitted && result.nativeOutcome.join() === 'complete') {
      test
        .info()
        .annotations.push({ type: 'NOT_RUN', description: 'Native quota abort was not triggered: the imposed one-byte quota still allowed a native commit.' });
      test.skip(true, 'NATIVE_QUOTA_TRIGGER_UNAVAILABLE: confirmed native commit despite the imposed quota; quota rollback remains unverified.');
    }
    expect(result).toEqual({ error: 'QuotaExceededError', nativeOutcome: ['abort'] });
    expect(await page.evaluate(() => window.cancellationCache.snapshot())).toEqual(before);
  } finally {
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    await cdp.detach();
  }
});
