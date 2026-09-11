import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import ts from 'typescript';
import type { IndexedDisplayCache } from '../../apps/control-center/src/display-cache/indexed-display-cache';
import type { DisplayCacheKey } from '../../apps/control-center/src/display-cache/display-cache-contract';

declare global {
  interface Window {
    testCache: IndexedDisplayCache;
  }
}

const origin = 'http://127.0.0.1:45873';
const moduleSource = ts.transpileModule(
  readFileSync(new URL('../../apps/control-center/src/display-cache/indexed-display-cache.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
).outputText;
const policySource = ts.transpileModule(readFileSync(new URL('../../apps/control-center/src/display-cache/display-cache-policy.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const key: DisplayCacheKey = {
  installation: 'isolated-installation',
  userId: 'isolated-user',
  sessionId: 'isolated-session',
  space: 'sources',
  generation: 4,
  permissionGeneration: 8,
  deletionGeneration: 3,
  schemaVersion: 1,
  watermark: 4,
  layoutVersion: null,
  queryKey: 'all',
};
const descriptor = { generation: 4, permissionGeneration: 8, deletionGeneration: 3, schemaVersion: 1, watermark: 4 };
const descriptors = { sources: descriptor, workshop: descriptor, hive: descriptor };

test.describe('Windows display cache native IndexedDB transactions', () => {
  test.skip(process.platform !== 'win32', 'Windows cache repair evidence');
  test.beforeEach(async ({ context }) => {
    await context.route(`${origin}/**`, async (route) => {
      await route.fulfill(
        route.request().url().endsWith('/cache.js')
          ? { contentType: 'text/javascript', body: moduleSource }
          : route.request().url().endsWith('/display-cache-policy')
            ? { contentType: 'text/javascript', body: policySource }
            : { contentType: 'text/html', body: '<!doctype html><title>Isolated cache transaction test</title>' },
      );
    });
  });

  test('rejects a late tab condition and record without replacing the adopted snapshot', async ({ context }) => {
    const first = await context.newPage();
    const second = await context.newPage();
    for (const page of [first, second]) {
      await page.goto(origin);
      await page.evaluate(async (url) => {
        const module = await import(url);
        window.testCache = new module.IndexedDisplayCache(new module.IndexedDbDisplayCacheBackend());
      }, `${origin}/cache.js`);
    }
    const oldVersion = await first.evaluate(() => window.testCache.version());
    const next = { ...key, generation: 5, watermark: 5 };
    const nextDescriptors = { ...descriptors, sources: { ...descriptor, generation: 5, watermark: 5 } };
    const adopted = await second.evaluate(
      async ({ key, descriptors, version }) => {
        const cache = window.testCache;
        const nextVersion = await cache.reconcile(key.installation, key.userId, key.sessionId, descriptors, version);
        if (nextVersion === null) throw new Error('new tab failed to adopt');
        return { version: nextVersion, stored: await cache.write(key, { rows: ['current'] }, nextVersion) };
      },
      { key: next, descriptors: nextDescriptors, version: oldVersion },
    );
    expect(adopted.stored).toBe(true);
    const stale = await first.evaluate(
      async ({ key, descriptors, version }) => {
        const cache = window.testCache;
        return {
          adopted: await cache.reconcile(key.installation, key.userId, key.sessionId, descriptors, version),
          stored: await cache.write(key, { rows: ['obsolete'] }, version),
          record: await cache.read(key),
        };
      },
      { key, descriptors, version: oldVersion },
    );
    expect(stale).toEqual({ adopted: null, stored: false, record: null });
    expect(await second.evaluate((key) => window.testCache.read(key), next)).toMatchObject({ value: { rows: ['current'] } });
    expect(await first.evaluate(() => window.testCache.version())).toBe(adopted.version);
  });

  for (const operation of ['clear', 'purge', 'evict'] as const) {
    test(`invalidates another connection's admitted version after ${operation}`, async ({ page }) => {
      await page.goto(origin);
      const result = await page.evaluate(
        async ({ url, key, descriptors, operation }) => {
          const module = await import(url);
          const first: IndexedDisplayCache = new module.IndexedDisplayCache(new module.IndexedDbDisplayCacheBackend());
          const secondBackend = new module.IndexedDbDisplayCacheBackend();
          const second: IndexedDisplayCache = new module.IndexedDisplayCache(secondBackend);
          const version = await first.reconcile(key.installation, key.userId, key.sessionId, descriptors, await first.version());
          if (version === null || !(await first.write(key, { rows: ['before'] }, version))) throw new Error('fixture adoption failed');
          if (operation === 'clear') await second.clear();
          else if (operation === 'purge') await second.purge({ installation: key.installation, userId: key.userId, sessionId: key.sessionId });
          else await secondBackend.evict(true);
          return {
            before: version,
            after: await second.version(),
            adopted: await first.reconcile(key.installation, key.userId, key.sessionId, descriptors, version),
            stored: await first.write(key, { rows: ['obsolete'] }, version),
            record: await second.read(key),
          };
        },
        { url: `${origin}/cache.js`, key, descriptors, operation },
      );
      expect(result.after).toBeGreaterThan(result.before);
      expect(result).toMatchObject({ adopted: null, stored: false, record: null });
    });
  }

  for (const corruption of ['missing', 'invalid', 'exhausted'] as const) {
    test(`rejects ${corruption} condition metadata without clearing retained records`, async ({ page }) => {
      await page.goto(origin);
      const result = await page.evaluate(
        async ({ url, key, descriptors, corruption }) => {
          const module = await import(url);
          const cache: IndexedDisplayCache = new module.IndexedDisplayCache(new module.IndexedDbDisplayCacheBackend());
          const version = await cache.reconcile(key.installation, key.userId, key.sessionId, descriptors, await cache.version());
          if (version === null || !(await cache.write(key, { rows: ['retained'] }, version))) throw new Error('fixture adoption failed');
          await new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('sapilume-display-cache');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const database = request.result;
              const transaction = database.transaction('latest', 'readwrite');
              const store = transaction.objectStore('latest');
              const entries = store.getAll();
              entries.onsuccess = () => {
                const condition = entries.result.find((entry) => entry.kind === 'DISPLAY_CACHE_CONDITION');
                if (condition === undefined) {
                  transaction.abort();
                  return;
                }
                if (corruption === 'missing') store.delete(condition.lookupKey);
                else store.put({ ...condition, version: corruption === 'invalid' ? -1 : Number.MAX_SAFE_INTEGER });
              };
              transaction.oncomplete = () => {
                database.close();
                resolve();
              };
              transaction.onabort = transaction.onerror = () => {
                database.close();
                reject(transaction.error);
              };
            };
          });
          const errors: string[] = [];
          for (const operation of [
            () => cache.version(),
            () => cache.reconcile(key.installation, key.userId, key.sessionId, descriptors, version),
            () => cache.write(key, { rows: ['replacement'] }, version),
            () => cache.clear(),
            () => cache.purge({ installation: key.installation, userId: key.userId, sessionId: key.sessionId }),
          ]) {
            try {
              await operation();
              errors.push('unexpected success');
            } catch (error) {
              errors.push(error instanceof Error ? error.message : String(error));
            }
          }
          return { errors, record: await cache.read(key), stats: await cache.stats() };
        },
        { url: `${origin}/cache.js`, key, descriptors, corruption },
      );
      const expectedError = corruption === 'exhausted' ? 'DISPLAY_CACHE_VERSION_EXHAUSTED' : 'DISPLAY_CACHE_CONDITION_INVALID';
      expect(result.errors).toEqual(Array.from({ length: 5 }, () => expectedError));
      expect(result.record).toMatchObject({ value: { rows: ['retained'] } });
      expect(result.stats.records).toBe(1);
    });
  }

  test('does not delete a newer database when an older cache owner opens it', async ({ page }) => {
    await page.goto(origin);
    const result = await page.evaluate(async (url) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('sapilume-display-cache', 5);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('future-records').put('retained', 'sentinel');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const module = await import(url);
        const cache: IndexedDisplayCache = new module.IndexedDisplayCache(new module.IndexedDbDisplayCacheBackend());
        let errorName = 'unexpected success';
        try {
          await cache.version();
        } catch (error) {
          errorName = error instanceof Error ? error.name : String(error);
        }
        const retained = await new Promise<unknown>((resolve, reject) => {
          const request = database.transaction('future-records').objectStore('future-records').get('sentinel');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        return { errorName, retained, version: database.version };
      } finally {
        database.close();
      }
    }, `${origin}/cache.js`);
    expect(result).toEqual({ errorName: 'VersionError', retained: 'retained', version: 5 });
  });

  test('rolls back condition adoption and record deletion in the same native transaction', async ({ page }) => {
    await page.goto(origin);
    const result = await page.evaluate(
      async ({ url, key, descriptors }) => {
        const module = await import(url);
        const cache: IndexedDisplayCache = new module.IndexedDisplayCache(new module.IndexedDbDisplayCacheBackend());
        const version = await cache.reconcile(key.installation, key.userId, key.sessionId, descriptors, await cache.version());
        if (version === null || !(await cache.write(key, { rows: ['retained'] }, version))) throw new Error('fixture adoption failed');
        const originalDelete = IDBObjectStore.prototype.delete;
        let aborted = false;
        IDBObjectStore.prototype.delete = function (query) {
          const request = originalDelete.call(this, query);
          if (this.name === 'records') {
            const transaction = this.transaction;
            request.addEventListener(
              'success',
              () => {
                aborted = true;
                transaction.abort();
              },
              { once: true },
            );
          }
          return request;
        };
        let rejected = false;
        try {
          await cache.reconcile(key.installation, key.userId, key.sessionId, { ...descriptors, sources: { ...descriptors.sources, generation: 5 } }, version);
        } catch {
          rejected = true;
        } finally {
          IDBObjectStore.prototype.delete = originalDelete;
        }
        return { aborted, rejected, before: version, after: await cache.version(), record: await cache.read(key) };
      },
      { url: `${origin}/cache.js`, key, descriptors },
    );
    expect(result.aborted).toBe(true);
    expect(result.rejected).toBe(true);
    expect(result.after).toBe(result.before);
    expect(result.record).toMatchObject({ value: { rows: ['retained'] } });
  });
});
