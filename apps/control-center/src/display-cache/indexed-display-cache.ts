import type {
  DisplayCacheBackend,
  DisplayCacheDescriptors,
  DisplayCacheKey,
  DisplayCachePurgeInput,
  DisplayCacheRecord,
  DisplayCacheSpace,
} from './display-cache-contract';
import {
  advanceCondition,
  CACHE_CONDITION_KEY,
  CACHE_ENTRY_MAX_BYTES,
  CACHE_HIGH_BYTES,
  CACHE_HIGH_RECORDS,
  CACHE_LOW_BYTES,
  CACHE_LOW_RECORDS,
  CACHE_TTL_MS,
  conditionAccepts,
  conditionVersion,
  descriptorMatches,
  displayCacheCondition,
  displayCacheKey,
  displayCacheLookupKey,
  encodedBytes,
  INITIAL_CACHE_CONDITION,
  isDisplayCacheRecord,
  isQuotaExceeded,
  latestPointerMismatches,
  purgeMatches,
  type DisplayCacheCondition,
} from './display-cache-policy';

export { displayCacheKey } from './display-cache-policy';

const CACHE_DATABASE = 'sapilume-display-cache';
const CACHE_DATABASE_VERSION = 4;
const CACHE_OPEN_TIMEOUT_MS = 250;
const CACHE_STORE = 'records';
const CACHE_LATEST_STORE = 'latest';
export class DisplayCacheEntryTooLarge extends Error {
  constructor(
    readonly byteSize: number,
    readonly limit: number,
  ) {
    super(`display cache entry is ${byteSize} bytes; limit is ${limit}`);
    this.name = 'DisplayCacheEntryTooLarge';
  }
}

export class InMemoryDisplayCacheBackend implements DisplayCacheBackend {
  private readonly entries = new Map<string, DisplayCacheRecord<unknown>>();
  private readonly latestEntries = new Map<string, string>();
  private condition: DisplayCacheCondition = INITIAL_CACHE_CONDITION;

  async version(): Promise<number> {
    return conditionVersion(this.condition);
  }

  async get<T>(key: string): Promise<DisplayCacheRecord<T> | null> {
    return (this.entries.get(key) as DisplayCacheRecord<T> | undefined) ?? null;
  }

  async latest<T>(lookupKey: string): Promise<DisplayCacheRecord<T> | null> {
    const cacheKey = this.latestEntries.get(lookupKey);
    if (cacheKey === undefined) return null;
    const record = this.entries.get(cacheKey);
    if (record === undefined || latestPointerMismatches(record, lookupKey, cacheKey)) {
      this.latestEntries.delete(lookupKey);
      return null;
    }
    return record as DisplayCacheRecord<T>;
  }

  async touch<T>(key: string, lastAccessedAtMs: number): Promise<DisplayCacheRecord<T> | null> {
    const current = this.entries.get(key) as DisplayCacheRecord<T> | undefined;
    if (current === undefined) return null;
    const touched = { ...current, lastAccessedAtMs };
    this.entries.set(key, touched);
    return touched;
  }

  async put<T>(record: DisplayCacheRecord<T>, expectedVersion: number): Promise<boolean> {
    if (conditionVersion(this.condition) !== expectedVersion || !conditionAccepts(this.condition, record.key)) return false;
    for (const entry of this.entries.values()) {
      if (
        entry.expiresAtMs <= record.storedAtMs ||
        (entry.key.installation === record.key.installation &&
          entry.key.userId === record.key.userId &&
          entry.key.space === record.key.space &&
          !descriptorMatches(entry.key, record.key))
      ) {
        this.deleteEntry(entry);
      }
    }
    this.entries.set(record.cacheKey, record);
    this.latestEntries.set(record.lookupKey, record.cacheKey);
    return true;
  }

  async records(): Promise<DisplayCacheRecord<unknown>[]> {
    return [...this.entries.values()];
  }

  async reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    nowMs: number,
    expectedVersion: number,
  ): Promise<number | null> {
    if (conditionVersion(this.condition) !== expectedVersion) return null;
    const condition = displayCacheCondition(installation, userId, sessionId, descriptors, advanceCondition(this.condition).version);
    this.condition = condition;
    for (const record of this.entries.values()) {
      if (!isDisplayCacheRecord(record) || record.expiresAtMs <= nowMs || !conditionAccepts(condition, record.key)) this.deleteEntry(record);
    }
    return condition.version;
  }

  async purge(input: DisplayCachePurgeInput): Promise<void> {
    this.condition = advanceCondition(this.condition);
    for (const record of this.entries.values()) {
      if (!isDisplayCacheRecord(record) || purgeMatches(record, input)) this.deleteEntry(record);
    }
  }

  async evict(force: boolean): Promise<void> {
    const records = [...this.entries.values()].filter(isDisplayCacheRecord);
    let bytes = records.reduce((total, record) => total + record.byteSize, 0);
    if (!force && records.length <= CACHE_HIGH_RECORDS && bytes <= CACHE_HIGH_BYTES) return;
    this.condition = advanceCondition(this.condition);
    const ordered = records.slice().sort((left, right) => left.lastAccessedAtMs - right.lastAccessedAtMs || left.cacheKey.localeCompare(right.cacheKey));
    const targetRecords = force ? Math.floor(records.length / 2) : CACHE_LOW_RECORDS;
    const targetBytes = force ? Math.floor(bytes / 2) : CACHE_LOW_BYTES;
    let count = records.length;
    for (const record of ordered) {
      if (count <= targetRecords && bytes <= targetBytes) break;
      this.deleteEntry(record);
      count -= 1;
      bytes -= record.byteSize;
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const record = this.entries.get(key);
      if (record !== undefined) this.deleteEntry(record);
    }
  }

  async clear(): Promise<void> {
    this.condition = advanceCondition(this.condition);
    this.entries.clear();
    this.latestEntries.clear();
  }

  private deleteEntry(record: Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>): void {
    this.entries.delete(record.cacheKey);
    if (this.latestEntries.get(record.lookupKey) === record.cacheKey) this.latestEntries.delete(record.lookupKey);
  }
}

function deleteIndexedRecord(store: IDBObjectStore, latest: IDBObjectStore, record: Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>): void {
  store.delete(record.cacheKey);
  const pointer = latest.get(record.lookupKey);
  pointer.onsuccess = () => {
    if ((pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey === record.cacheKey) latest.delete(record.lookupKey);
  };
}

function advanceIndexedCondition(latest: IDBObjectStore, transaction: IDBTransaction, reject: (error: unknown) => void): void {
  const request = latest.get(CACHE_CONDITION_KEY);
  request.onsuccess = () => {
    try {
      latest.put(advanceCondition(request.result));
    } catch (error) {
      reject(error);
      transaction.abort();
    }
  };
}

export class IndexedDbDisplayCacheBackend implements DisplayCacheBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

  async version(): Promise<number> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(CACHE_LATEST_STORE, 'readonly').objectStore(CACHE_LATEST_STORE).get(CACHE_CONDITION_KEY);
      request.onsuccess = () => {
        try {
          resolve(conditionVersion(request.result));
        } catch (error) {
          reject(error);
        }
      };
      request.onerror = () => reject(request.error);
    });
  }

  async get<T>(key: string): Promise<DisplayCacheRecord<T> | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).get(key);
      request.onsuccess = () => resolve((request.result as DisplayCacheRecord<T> | undefined) ?? null);
      request.onerror = () => reject(request.error);
    });
  }

  async latest<T>(lookupKey: string): Promise<DisplayCacheRecord<T> | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([CACHE_LATEST_STORE, CACHE_STORE], 'readwrite');
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const pointer = latest.get(lookupKey);
      let match: DisplayCacheRecord<T> | null = null;
      pointer.onerror = () => reject(pointer.error);
      pointer.onsuccess = () => {
        const cacheKey = (pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey;
        if (typeof cacheKey !== 'string') {
          latest.delete(lookupKey);
          return;
        }
        const record = transaction.objectStore(CACHE_STORE).get(cacheKey);
        record.onerror = () => reject(record.error);
        record.onsuccess = () => {
          const candidate = record.result as DisplayCacheRecord<T> | undefined;
          if (candidate === undefined || latestPointerMismatches(candidate, lookupKey, cacheKey)) {
            latest.delete(lookupKey);
            return;
          }
          match = candidate;
        };
      };
      transaction.oncomplete = () => resolve(match);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async touch<T>(key: string, lastAccessedAtMs: number): Promise<DisplayCacheRecord<T> | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(CACHE_STORE, 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const request = store.get(key);
      let touched: DisplayCacheRecord<T> | null = null;
      request.onsuccess = () => {
        const current = request.result as DisplayCacheRecord<T> | undefined;
        if (current === undefined) return;
        touched = { ...current, lastAccessedAtMs };
        store.put(touched);
      };
      transaction.oncomplete = () => resolve(touched);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async put<T>(record: DisplayCacheRecord<T>, expectedVersion: number): Promise<boolean> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const conditionRequest = latest.get(CACHE_CONDITION_KEY);
      let stored = false;
      conditionRequest.onsuccess = () => {
        const persistedCondition = conditionRequest.result as unknown;
        try {
          if (conditionVersion(persistedCondition) !== expectedVersion) return;
          if (!conditionAccepts(persistedCondition as DisplayCacheCondition, record.key)) return;
        } catch (error) {
          reject(error);
          transaction.abort();
          return;
        }
        const records = store.getAll();
        records.onsuccess = () => {
          for (const candidate of records.result as unknown[]) {
            if (!isDisplayCacheRecord(candidate)) {
              const invalid = candidate as Partial<DisplayCacheRecord<unknown>>;
              if (typeof invalid.cacheKey === 'string') {
                if (typeof invalid.lookupKey === 'string') {
                  deleteIndexedRecord(store, latest, invalid as Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>);
                } else store.delete(invalid.cacheKey);
              }
              continue;
            }
            if (
              candidate.expiresAtMs <= record.storedAtMs ||
              (candidate.key.installation === record.key.installation &&
                candidate.key.userId === record.key.userId &&
                candidate.key.space === record.key.space &&
                !descriptorMatches(candidate.key, record.key))
            ) {
              deleteIndexedRecord(store, latest, candidate);
            }
          }
          store.put(record);
          latest.put({ lookupKey: record.lookupKey, cacheKey: record.cacheKey });
          stored = true;
        };
      };
      transaction.oncomplete = () => resolve(stored);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async records(): Promise<DisplayCacheRecord<unknown>[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).getAll();
      request.onsuccess = () => resolve(request.result as DisplayCacheRecord<unknown>[]);
      request.onerror = () => reject(request.error);
    });
  }

  async reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    nowMs: number,
    expectedVersion: number,
  ): Promise<number | null> {
    const db = await this.open();
    return new Promise<number | null>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      let adoptedVersion: number | null = null;
      const request = latest.get(CACHE_CONDITION_KEY);
      request.onsuccess = () => {
        let condition: DisplayCacheCondition;
        try {
          if (conditionVersion(request.result) !== expectedVersion) return;
          condition = displayCacheCondition(installation, userId, sessionId, descriptors, advanceCondition(request.result).version);
        } catch (error) {
          reject(error);
          transaction.abort();
          return;
        }
        latest.put(condition);
        adoptedVersion = condition.version;
        const records = store.getAll();
        records.onsuccess = () => {
          for (const candidate of records.result as unknown[]) {
            if (!isDisplayCacheRecord(candidate)) {
              const invalid = candidate as Partial<DisplayCacheRecord<unknown>>;
              if (typeof invalid.cacheKey === 'string') {
                if (typeof invalid.lookupKey === 'string') {
                  deleteIndexedRecord(store, latest, invalid as Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>);
                } else store.delete(invalid.cacheKey);
              }
              continue;
            }
            if (candidate.expiresAtMs <= nowMs || !conditionAccepts(condition, candidate.key)) deleteIndexedRecord(store, latest, candidate);
          }
        };
      };
      transaction.oncomplete = () => resolve(adoptedVersion);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async purge(input: DisplayCachePurgeInput): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      advanceIndexedCondition(latest, transaction, reject);
      const records = store.getAll();
      records.onsuccess = () => {
        for (const candidate of records.result as unknown[]) {
          if (!isDisplayCacheRecord(candidate)) {
            const invalid = candidate as Partial<DisplayCacheRecord<unknown>>;
            if (typeof invalid.cacheKey === 'string') {
              if (typeof invalid.lookupKey === 'string') {
                deleteIndexedRecord(store, latest, invalid as Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>);
              } else store.delete(invalid.cacheKey);
            }
          } else if (purgeMatches(candidate, input)) deleteIndexedRecord(store, latest, candidate);
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async evict(force: boolean): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const request = store.getAll();
      request.onsuccess = () => {
        const records = (request.result as unknown[]).filter(isDisplayCacheRecord);
        let bytes = records.reduce((total, record) => total + record.byteSize, 0);
        if (!force && records.length <= CACHE_HIGH_RECORDS && bytes <= CACHE_HIGH_BYTES) return;
        advanceIndexedCondition(latest, transaction, reject);
        const ordered = records.slice().sort((left, right) => left.lastAccessedAtMs - right.lastAccessedAtMs || left.cacheKey.localeCompare(right.cacheKey));
        const targetRecords = force ? Math.floor(records.length / 2) : CACHE_LOW_RECORDS;
        const targetBytes = force ? Math.floor(bytes / 2) : CACHE_LOW_BYTES;
        let count = records.length;
        for (const record of ordered) {
          if (count <= targetRecords && bytes <= targetBytes) break;
          deleteIndexedRecord(store, latest, record);
          count -= 1;
          bytes -= record.byteSize;
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async delete(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      for (const key of keys) {
        const request = store.get(key);
        request.onsuccess = () => {
          const record = request.result as DisplayCacheRecord<unknown> | undefined;
          if (record === undefined) return;
          const pointer = latest.get(record.lookupKey);
          pointer.onsuccess = () => {
            if ((pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey === key) {
              latest.delete(record.lookupKey);
            }
          };
        };
        store.delete(key);
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async clear(): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      transaction.objectStore(CACHE_STORE).clear();
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const condition = latest.get(CACHE_CONDITION_KEY);
      condition.onsuccess = () => {
        try {
          const next = advanceCondition(condition.result);
          latest.clear();
          latest.put(next);
        } catch (error) {
          reject(error);
          transaction.abort();
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise !== null) return this.dbPromise;
    this.dbPromise = this.openDatabase();
    return this.dbPromise;
  }

  private openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(CACHE_DATABASE, CACHE_DATABASE_VERSION);
      let settled = false;
      const timeout = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.dbPromise = null;
        reject(new Error('DISPLAY_CACHE_OPEN_TIMEOUT'));
      }, CACHE_OPEN_TIMEOUT_MS);
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timeout);
        this.dbPromise = null;
        reject(new Error('DISPLAY_CACHE_OPEN_BLOCKED'));
      };
      request.onupgradeneeded = () => {
        const database = request.result;
        if (database.objectStoreNames.contains(CACHE_STORE)) database.deleteObjectStore(CACHE_STORE);
        if (database.objectStoreNames.contains(CACHE_LATEST_STORE)) {
          database.deleteObjectStore(CACHE_LATEST_STORE);
        }
        const store = database.createObjectStore(CACHE_STORE, { keyPath: 'cacheKey' });
        store.createIndex('lastAccessedAtMs', 'lastAccessedAtMs');
        store.createIndex('expiresAtMs', 'expiresAtMs');
        store.createIndex('generation', [
          'key.installation',
          'key.userId',
          'key.sessionId',
          'key.space',
          'key.generation',
          'key.permissionGeneration',
          'key.deletionGeneration',
        ]);
        database.createObjectStore(CACHE_LATEST_STORE, { keyPath: 'lookupKey' }).put(INITIAL_CACHE_CONDITION);
      };
      request.onsuccess = () => {
        const database = request.result;
        if (settled) {
          database.close();
          return;
        }
        settled = true;
        globalThis.clearTimeout(timeout);
        database.onversionchange = () => {
          database.close();
          this.dbPromise = null;
        };
        resolve(database);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timeout);
        this.dbPromise = null;
        reject(request.error);
      };
    });
  }
}

export class IndexedDisplayCache {
  constructor(
    private readonly backend: DisplayCacheBackend,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  version(): Promise<number> {
    return this.backend.version();
  }

  async read<T>(key: DisplayCacheKey): Promise<DisplayCacheRecord<T> | null> {
    const cacheKey = displayCacheKey(key);
    const candidate = await this.backend.get<T>(cacheKey);
    const nowMs = this.nowMs();
    if (candidate === null) return null;
    if (!isDisplayCacheRecord(candidate)) {
      await this.backend.delete([cacheKey]);
      return null;
    }
    const record = candidate as DisplayCacheRecord<T>;
    if (record.expiresAtMs <= nowMs || displayCacheKey(record.key) !== cacheKey) {
      await this.backend.delete([cacheKey]);
      return null;
    }
    const touched = await this.backend.touch<T>(cacheKey, nowMs);
    if (touched === null) return null;
    if (!isDisplayCacheRecord(touched) || touched.expiresAtMs <= nowMs || displayCacheKey(touched.key) !== cacheKey) {
      await this.backend.delete([cacheKey]);
      return null;
    }
    return touched;
  }

  async readMatching<T>(
    input: {
      readonly installation: string;
      readonly userId: string;
      readonly sessionId: string;
      readonly space: DisplayCacheSpace;
      readonly queryKey: string;
      readonly generation: number;
      readonly permissionGeneration: number;
      readonly deletionGeneration: number;
      readonly schemaVersion: number;
      readonly watermark: number;
    },
    expectedVersion: number,
  ): Promise<DisplayCacheRecord<T> | null> {
    const match = await this.backend.latest<T>(displayCacheLookupKey(input));
    if (match === null) return null;
    if (!isDisplayCacheRecord(match)) {
      if (typeof (match as Partial<DisplayCacheRecord<T>>).cacheKey === 'string') {
        await this.backend.delete([(match as Partial<DisplayCacheRecord<T>>).cacheKey!]);
      }
      return null;
    }
    const record = await this.read<T>(match.key);
    return (await this.backend.version()) === expectedVersion ? record : null;
  }

  async write<T>(key: DisplayCacheKey, value: T, expectedVersion: number): Promise<boolean> {
    const byteSize = encodedBytes(value);
    const limit = CACHE_ENTRY_MAX_BYTES[key.space];
    if (byteSize > limit) throw new DisplayCacheEntryTooLarge(byteSize, limit);
    const nowMs = this.nowMs();
    const record: DisplayCacheRecord<T> = {
      cacheKey: displayCacheKey(key),
      lookupKey: displayCacheLookupKey(key),
      key,
      value,
      byteSize,
      storedAtMs: nowMs,
      lastAccessedAtMs: nowMs,
      expiresAtMs: nowMs + CACHE_TTL_MS,
    };
    let stored: boolean;
    try {
      stored = await this.backend.put(record, expectedVersion);
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
      try {
        await this.backend.evict(true);
      } catch (cleanupError) {
        if (!isQuotaExceeded(cleanupError)) throw cleanupError;
        await this.backend.clear();
      }
      return false;
    }
    if (stored) await this.backend.evict(false);
    return stored;
  }

  async reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    expectedVersion: number,
  ): Promise<number | null> {
    const nowMs = this.nowMs();
    const adoptedVersion = await this.backend.reconcile(installation, userId, sessionId, descriptors, nowMs, expectedVersion);
    if (adoptedVersion === null) return null;
    await this.backend.evict(false);
    return adoptedVersion;
  }

  async purge(input: DisplayCachePurgeInput): Promise<void> {
    await this.backend.purge(input);
  }

  async delete(key: DisplayCacheKey): Promise<void> {
    await this.backend.delete([displayCacheKey(key)]);
  }

  async clear(): Promise<void> {
    await this.backend.clear();
  }

  async stats(): Promise<{ readonly records: number; readonly bytes: number }> {
    const records = await this.records();
    return { records: records.length, bytes: records.reduce((total, record) => total + record.byteSize, 0) };
  }

  private async records(): Promise<DisplayCacheRecord<unknown>[]> {
    const candidates = (await this.backend.records()) as unknown[];
    const valid: DisplayCacheRecord<unknown>[] = [];
    const invalidKeys: string[] = [];
    for (const candidate of candidates) {
      if (isDisplayCacheRecord(candidate)) valid.push(candidate);
      else if (typeof candidate === 'object' && candidate !== null && typeof (candidate as { cacheKey?: unknown }).cacheKey === 'string')
        invalidKeys.push((candidate as { cacheKey: string }).cacheKey);
      else {
        await this.backend.clear();
        return [];
      }
    }
    if (invalidKeys.length > 0) await this.backend.delete(invalidKeys);
    return valid;
  }
}

export const displayCache = new IndexedDisplayCache(new IndexedDbDisplayCacheBackend());
