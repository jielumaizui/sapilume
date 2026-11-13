import { CACHE_METADATA_INDEX, CACHE_METADATA_FIELDS, encodeIndexedRecord, decodeIndexedRecord, readIndexedMetadata } from './indexed-display-cache-metadata';
import { settleIndexedTransaction } from './display-cache-transaction';
import type {
  DisplayCacheBackend,
  DisplayCacheDescriptors,
  DisplayCacheKey,
  DisplayCacheMetadata,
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
  isDisplayCacheMetadata,
  isQuotaExceeded,
  latestPointerMismatches,
  purgeMatches,
  type DisplayCacheCondition,
} from './display-cache-policy';

export { displayCacheKey } from './display-cache-policy';

const CACHE_DATABASE = 'sapilume-display-cache';
const CACHE_DATABASE_VERSION = 5;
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

  async version(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    return conditionVersion(this.condition);
  }

  async get<T>(key: string, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    return (this.entries.get(key) as DisplayCacheRecord<T> | undefined) ?? null;
  }

  async latest<T>(lookupKey: string, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const cacheKey = this.latestEntries.get(lookupKey);
    if (cacheKey === undefined) return null;
    const record = this.entries.get(cacheKey);
    if (record === undefined || latestPointerMismatches(record, lookupKey, cacheKey)) {
      this.latestEntries.delete(lookupKey);
      return null;
    }
    return record as DisplayCacheRecord<T>;
  }

  async touch<T>(key: string, lastAccessedAtMs: number, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const current = this.entries.get(key) as DisplayCacheRecord<T> | undefined;
    if (current === undefined) return null;
    const touched = { ...current, lastAccessedAtMs };
    this.entries.set(key, touched);
    return touched;
  }

  async put<T>(record: DisplayCacheRecord<T>, expectedVersion: number, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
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

  async metadata(): Promise<DisplayCacheMetadata[]> {
    return [...this.entries.values()].map(({ cacheKey, lookupKey, key, byteSize, storedAtMs, lastAccessedAtMs, expiresAtMs }) => ({
      cacheKey,
      lookupKey,
      key,
      byteSize,
      storedAtMs,
      lastAccessedAtMs,
      expiresAtMs,
    }));
  }

  async reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    nowMs: number,
    expectedVersion: number,
    signal?: AbortSignal,
  ): Promise<number | null> {
    signal?.throwIfAborted();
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

  async evict(force: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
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

  async delete(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const key of keys) {
      const record = this.entries.get(key);
      if (record !== undefined) this.deleteEntry(record);
    }
  }

  async clear(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.condition = advanceCondition(this.condition);
    this.entries.clear();
    this.latestEntries.clear();
  }

  private deleteEntry(record: Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>): void {
    this.entries.delete(record.cacheKey);
    if (this.latestEntries.get(record.lookupKey) === record.cacheKey) this.latestEntries.delete(record.lookupKey);
  }
}

function deleteIndexedRecord(
  store: IDBObjectStore,
  latest: IDBObjectStore,
  record: Pick<DisplayCacheRecord<unknown>, 'cacheKey' | 'lookupKey'>,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) return;
  store.delete(record.cacheKey);
  const pointer = latest.get(record.lookupKey);
  pointer.onsuccess = () => {
    if (signal?.aborted) return;
    if ((pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey === record.cacheKey) latest.delete(record.lookupKey);
  };
}

function advanceIndexedCondition(latest: IDBObjectStore, fail: (error: unknown) => void, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  const request = latest.get(CACHE_CONDITION_KEY);
  request.onsuccess = () => {
    if (signal?.aborted) return;
    try {
      latest.put(advanceCondition(request.result));
    } catch (error) {
      fail(error);
    }
  };
}

export class IndexedDbDisplayCacheBackend implements DisplayCacheBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

  async version(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(CACHE_LATEST_STORE, 'readonly');
      let version = 0;
      const fail = settleIndexedTransaction(transaction, signal, resolve, reject, () => version);
      const request = transaction.objectStore(CACHE_LATEST_STORE).get(CACHE_CONDITION_KEY);
      request.onsuccess = () => {
        if (signal?.aborted) return;
        try {
          version = conditionVersion(request.result);
        } catch (error) {
          fail(error);
        }
      };
    });
  }

  async get<T>(key: string, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(CACHE_STORE, 'readonly');
      let record: DisplayCacheRecord<T> | null = null;
      settleIndexedTransaction(transaction, signal, resolve, reject, () => record);
      const request = transaction.objectStore(CACHE_STORE).get(key);
      request.onsuccess = () => {
        if (signal?.aborted) return;
        record = decodeIndexedRecord<T>(request.result);
      };
    });
  }

  async latest<T>(lookupKey: string, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([CACHE_LATEST_STORE, CACHE_STORE], 'readwrite');
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const pointer = latest.get(lookupKey);
      let match: DisplayCacheRecord<T> | null = null;
      settleIndexedTransaction(transaction, signal, resolve, reject, () => match);
      pointer.onsuccess = () => {
        if (signal?.aborted) return;
        const cacheKey = (pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey;
        if (typeof cacheKey !== 'string') {
          latest.delete(lookupKey);
          return;
        }
        const record = transaction.objectStore(CACHE_STORE).get(cacheKey);
        record.onsuccess = () => {
          if (signal?.aborted) return;
          const candidate = decodeIndexedRecord<T>(record.result);
          if (candidate === null || latestPointerMismatches(candidate, lookupKey, cacheKey)) {
            latest.delete(lookupKey);
            return;
          }
          match = candidate;
        };
      };
    });
  }

  async touch<T>(key: string, lastAccessedAtMs: number, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(CACHE_STORE, 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const request = store.get(key);
      let touched: DisplayCacheRecord<T> | null = null;
      settleIndexedTransaction(transaction, signal, resolve, reject, () => touched);
      request.onsuccess = () => {
        if (signal?.aborted) return;
        const current = decodeIndexedRecord<T>(request.result);
        if (current === null) return;
        touched = current;
        if (!isDisplayCacheRecord(current)) return;
        touched = { ...current, lastAccessedAtMs };
        store.put(encodeIndexedRecord(touched));
      };
    });
  }

  async put<T>(record: DisplayCacheRecord<T>, expectedVersion: number, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const conditionRequest = latest.get(CACHE_CONDITION_KEY);
      let stored = false;
      const fail = settleIndexedTransaction(transaction, signal, resolve, reject, () => stored);
      conditionRequest.onsuccess = () => {
        if (signal?.aborted) return;
        const persistedCondition = conditionRequest.result as unknown;
        try {
          if (conditionVersion(persistedCondition) !== expectedVersion) return;
          if (!conditionAccepts(persistedCondition as DisplayCacheCondition, record.key)) return;
        } catch (error) {
          fail(error);
          return;
        }
        readIndexedMetadata(
          store,
          latest,
          fail,
          (metadata) => {
            if (metadata === null) return;
            for (const candidate of metadata) {
              if (
                candidate.expiresAtMs <= record.storedAtMs ||
                (candidate.key.installation === record.key.installation &&
                  candidate.key.userId === record.key.userId &&
                  candidate.key.space === record.key.space &&
                  !descriptorMatches(candidate.key, record.key))
              )
                deleteIndexedRecord(store, latest, candidate, signal);
            }
            const write = store.put(encodeIndexedRecord(record));
            write.onsuccess = () => {
              if (signal?.aborted) return;
              // Queue the new pointer after any expired-record pointer deletions in this transaction.
              latest.put({ lookupKey: record.lookupKey, cacheKey: record.cacheKey });
              stored = true;
            };
          },
          signal,
        );
      };
    });
  }

  async metadata(): Promise<DisplayCacheMetadata[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      let metadata: DisplayCacheMetadata[] = [];
      const fail = settleIndexedTransaction(transaction, undefined, resolve, reject, () => metadata);
      readIndexedMetadata(transaction.objectStore(CACHE_STORE), transaction.objectStore(CACHE_LATEST_STORE), fail, (result) => {
        metadata = result ?? [];
      });
    });
  }

  async reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    nowMs: number,
    expectedVersion: number,
    signal?: AbortSignal,
  ): Promise<number | null> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    return new Promise<number | null>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      let adoptedVersion: number | null = null;
      const fail = settleIndexedTransaction(transaction, signal, resolve, reject, () => adoptedVersion);
      const request = latest.get(CACHE_CONDITION_KEY);
      request.onsuccess = () => {
        if (signal?.aborted) return;
        let condition: DisplayCacheCondition;
        try {
          if (conditionVersion(request.result) !== expectedVersion) return;
          condition = displayCacheCondition(installation, userId, sessionId, descriptors, advanceCondition(request.result).version);
        } catch (error) {
          fail(error);
          return;
        }
        readIndexedMetadata(
          store,
          latest,
          fail,
          (metadata) => {
            if (metadata === null) return;
            latest.put(condition);
            adoptedVersion = condition.version;
            for (const candidate of metadata) {
              if (candidate.expiresAtMs <= nowMs || !conditionAccepts(condition, candidate.key)) deleteIndexedRecord(store, latest, candidate, signal);
            }
          },
          signal,
        );
      };
    });
  }

  async purge(input: DisplayCachePurgeInput): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const fail = settleIndexedTransaction(transaction, undefined, resolve, reject, () => undefined);
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      readIndexedMetadata(store, latest, fail, (metadata) => {
        if (metadata === null) return;
        advanceIndexedCondition(latest, fail);
        for (const candidate of metadata) {
          if (purgeMatches(candidate, input)) deleteIndexedRecord(store, latest, candidate);
        }
      });
    });
  }

  async evict(force: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const fail = settleIndexedTransaction(transaction, signal, resolve, reject, () => undefined);
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      readIndexedMetadata(
        store,
        latest,
        fail,
        (records) => {
          if (records === null) return;
          let bytes = records.reduce((total, record) => total + record.byteSize, 0);
          if (!force && records.length <= CACHE_HIGH_RECORDS && bytes <= CACHE_HIGH_BYTES) return;
          advanceIndexedCondition(latest, fail, signal);
          const ordered = records.slice().sort((left, right) => left.lastAccessedAtMs - right.lastAccessedAtMs || left.cacheKey.localeCompare(right.cacheKey));
          const targetRecords = force ? Math.floor(records.length / 2) : CACHE_LOW_RECORDS;
          const targetBytes = force ? Math.floor(bytes / 2) : CACHE_LOW_BYTES;
          let count = records.length;
          for (const record of ordered) {
            if (count <= targetRecords && bytes <= targetBytes) break;
            deleteIndexedRecord(store, latest, record, signal);
            count -= 1;
            bytes -= record.byteSize;
          }
        },
        signal,
      );
    });
  }

  async delete(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (keys.length === 0) return;
    const db = await this.open();
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      settleIndexedTransaction(transaction, signal, resolve, reject, () => undefined);
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      for (const key of keys) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (signal?.aborted) return;
          const record = request.result as DisplayCacheRecord<unknown> | undefined;
          if (record === undefined) return;
          const pointer = latest.get(record.lookupKey);
          pointer.onsuccess = () => {
            if (signal?.aborted) return;
            if ((pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey === key) {
              latest.delete(record.lookupKey);
            }
          };
        };
        store.delete(key);
      }
    });
  }

  async clear(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const db = await this.open();
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const fail = settleIndexedTransaction(transaction, signal, resolve, reject, () => undefined);
      transaction.objectStore(CACHE_STORE).clear();
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const condition = latest.get(CACHE_CONDITION_KEY);
      condition.onsuccess = () => {
        if (signal?.aborted) return;
        try {
          const next = advanceCondition(condition.result);
          latest.clear();
          latest.put(next);
        } catch (error) {
          fail(error);
        }
      };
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
        store.createIndex(CACHE_METADATA_INDEX, CACHE_METADATA_FIELDS);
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

  version(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    return this.backend.version(signal);
  }

  async read<T>(key: DisplayCacheKey, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const cacheKey = displayCacheKey(key);
    const candidate = await this.backend.get<T>(cacheKey, signal);
    signal?.throwIfAborted();
    const nowMs = this.nowMs();
    if (candidate === null) return null;
    if (!isDisplayCacheRecord(candidate)) {
      await this.backend.delete([cacheKey], signal);
      signal?.throwIfAborted();
      return null;
    }
    const record = candidate as DisplayCacheRecord<T>;
    if (record.expiresAtMs <= nowMs || displayCacheKey(record.key) !== cacheKey) {
      await this.backend.delete([cacheKey], signal);
      signal?.throwIfAborted();
      return null;
    }
    const touched = await this.backend.touch<T>(cacheKey, nowMs, signal);
    signal?.throwIfAborted();
    if (touched === null) return null;
    if (!isDisplayCacheRecord(touched) || touched.expiresAtMs <= nowMs || displayCacheKey(touched.key) !== cacheKey) {
      await this.backend.delete([cacheKey], signal);
      signal?.throwIfAborted();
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
    signal?: AbortSignal,
  ): Promise<DisplayCacheRecord<T> | null> {
    signal?.throwIfAborted();
    const match = await this.backend.latest<T>(displayCacheLookupKey(input), signal);
    signal?.throwIfAborted();
    if (match === null) return null;
    if (!isDisplayCacheRecord(match)) {
      if (typeof (match as Partial<DisplayCacheRecord<T>>).cacheKey === 'string') {
        await this.backend.delete([(match as Partial<DisplayCacheRecord<T>>).cacheKey!], signal);
        signal?.throwIfAborted();
      }
      return null;
    }
    const record = await this.read<T>(match.key, signal);
    signal?.throwIfAborted();
    const version = await this.backend.version(signal);
    signal?.throwIfAborted();
    return version === expectedVersion ? record : null;
  }

  async write<T>(key: DisplayCacheKey, value: T, expectedVersion: number, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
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
      stored = await this.backend.put(record, expectedVersion, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!isQuotaExceeded(error)) throw error;
      try {
        await this.backend.evict(true, signal);
        signal?.throwIfAborted();
      } catch (cleanupError) {
        if (signal?.aborted) throw cleanupError;
        if (!isQuotaExceeded(cleanupError)) throw cleanupError;
        await this.backend.clear(signal);
        signal?.throwIfAborted();
      }
      return false;
    }
    // A committed body stays committed if cancellation wins after oncomplete.
    if (stored) await this.backend.evict(false);
    else signal?.throwIfAborted();
    return stored;
  }

  async reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    expectedVersion: number,
    signal?: AbortSignal,
  ): Promise<number | null> {
    signal?.throwIfAborted();
    const nowMs = this.nowMs();
    const adoptedVersion = await this.backend.reconcile(installation, userId, sessionId, descriptors, nowMs, expectedVersion, signal);
    signal?.throwIfAborted();
    if (adoptedVersion === null) return null;
    await this.backend.evict(false, signal);
    signal?.throwIfAborted();
    return adoptedVersion;
  }

  async purge(input: DisplayCachePurgeInput): Promise<void> {
    await this.backend.purge(input);
  }

  async delete(key: DisplayCacheKey, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.backend.delete([displayCacheKey(key)], signal);
    signal?.throwIfAborted();
  }

  async clear(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.backend.clear(signal);
    signal?.throwIfAborted();
  }

  async stats(): Promise<{ readonly records: number; readonly bytes: number }> {
    const records = await this.metadata();
    return { records: records.length, bytes: records.reduce((total, record) => total + record.byteSize, 0) };
  }

  private async metadata(): Promise<DisplayCacheMetadata[]> {
    const candidates = (await this.backend.metadata()) as unknown[];
    const valid: DisplayCacheMetadata[] = [];
    const invalidKeys: string[] = [];
    for (const candidate of candidates) {
      if (isDisplayCacheMetadata(candidate)) valid.push(candidate);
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
