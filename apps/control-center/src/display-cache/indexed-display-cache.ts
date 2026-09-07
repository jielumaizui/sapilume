import type {
  DisplayCacheBackend,
  DisplayCacheDescriptor,
  DisplayCacheDescriptors,
  DisplayCacheKey,
  DisplayCachePurgeInput,
  DisplayCacheRecord,
  DisplayCacheSpace,
} from './display-cache-contract';

const CACHE_DATABASE = 'sapilume-display-cache';
const CACHE_DATABASE_VERSION = 3;
const CACHE_OPEN_TIMEOUT_MS = 250;
const CACHE_STORE = 'records';
const CACHE_LATEST_STORE = 'latest';
const CACHE_CONDITION_KEY = '\u0000sapilume-display-cache-condition';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const CACHE_MAX_RECORDS = 2_048;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_HIGH_RECORDS = Math.floor(CACHE_MAX_RECORDS * 0.75);
const CACHE_LOW_RECORDS = Math.floor(CACHE_MAX_RECORDS * 0.5);
const CACHE_HIGH_BYTES = Math.floor(CACHE_MAX_BYTES * 0.75);
const CACHE_LOW_BYTES = Math.floor(CACHE_MAX_BYTES * 0.5);
const CACHE_ENTRY_MAX_BYTES: Readonly<Record<DisplayCacheSpace, number>> = {
  sources: 512 * 1024,
  workshop: 512 * 1024,
  hive: 2 * 1024 * 1024,
};

interface DisplayCacheCondition {
  readonly lookupKey: typeof CACHE_CONDITION_KEY;
  readonly kind: 'DISPLAY_CACHE_CONDITION';
  readonly installation: string;
  readonly userId: string;
  readonly descriptors: DisplayCacheDescriptors;
}

function isDisplayCacheDescriptor(value: unknown): value is DisplayCacheDescriptor {
  if (typeof value !== 'object' || value === null) return false;
  const descriptor = value as Partial<DisplayCacheDescriptor>;
  return (
    Number.isSafeInteger(descriptor.generation) &&
    descriptor.generation! >= 0 &&
    Number.isSafeInteger(descriptor.permissionGeneration) &&
    descriptor.permissionGeneration! >= 0 &&
    Number.isSafeInteger(descriptor.deletionGeneration) &&
    descriptor.deletionGeneration! >= 0 &&
    Number.isSafeInteger(descriptor.schemaVersion) &&
    descriptor.schemaVersion! >= 1 &&
    Number.isSafeInteger(descriptor.watermark) &&
    descriptor.watermark! >= 0
  );
}

function isDisplayCacheCondition(value: unknown): value is DisplayCacheCondition {
  if (typeof value !== 'object' || value === null) return false;
  const condition = value as Partial<DisplayCacheCondition>;
  return (
    condition.lookupKey === CACHE_CONDITION_KEY &&
    condition.kind === 'DISPLAY_CACHE_CONDITION' &&
    typeof condition.installation === 'string' &&
    condition.installation.length > 0 &&
    typeof condition.userId === 'string' &&
    condition.userId.length > 0 &&
    typeof condition.descriptors === 'object' &&
    condition.descriptors !== null &&
    isDisplayCacheDescriptor(condition.descriptors.sources) &&
    isDisplayCacheDescriptor(condition.descriptors.workshop) &&
    isDisplayCacheDescriptor(condition.descriptors.hive)
  );
}

function displayCacheCondition(installation: string, userId: string, descriptors: DisplayCacheDescriptors): DisplayCacheCondition {
  return {
    lookupKey: CACHE_CONDITION_KEY,
    kind: 'DISPLAY_CACHE_CONDITION',
    installation,
    userId,
    descriptors,
  };
}

function descriptorMatches(key: DisplayCacheKey, descriptor: DisplayCacheDescriptor): boolean {
  return (
    key.generation === descriptor.generation &&
    key.permissionGeneration === descriptor.permissionGeneration &&
    key.deletionGeneration === descriptor.deletionGeneration &&
    key.schemaVersion === descriptor.schemaVersion &&
    key.watermark === descriptor.watermark
  );
}

function conditionAccepts(condition: DisplayCacheCondition, key: DisplayCacheKey): boolean {
  return condition.installation === key.installation && condition.userId === key.userId && descriptorMatches(key, condition.descriptors[key.space]);
}

function purgeMatches(record: DisplayCacheRecord<unknown>, input: DisplayCachePurgeInput): boolean {
  return (
    record.key.installation === input.installation &&
    record.key.userId === input.userId &&
    (input.space === undefined || record.key.space === input.space) &&
    (input.queryKey === undefined || record.key.queryKey === input.queryKey) &&
    (input.generation === undefined || record.key.generation === input.generation) &&
    (input.permissionGeneration === undefined || record.key.permissionGeneration === input.permissionGeneration) &&
    (input.deletionGeneration === undefined || record.key.deletionGeneration === input.deletionGeneration)
  );
}

export function displayCacheKey(key: DisplayCacheKey): string {
  return [
    key.installation,
    key.userId,
    key.space,
    key.queryKey,
    key.generation,
    key.permissionGeneration,
    key.deletionGeneration,
    key.schemaVersion,
    key.watermark,
    key.layoutVersion ?? 'none',
  ].join('\u0000');
}

function displayCacheLookupKey(key: Omit<DisplayCacheKey, 'layoutVersion'>): string {
  return [
    key.installation,
    key.userId,
    key.space,
    key.queryKey,
    key.generation,
    key.permissionGeneration,
    key.deletionGeneration,
    key.schemaVersion,
    key.watermark,
  ].join('\u0000');
}

function encodedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function isQuotaExceeded(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'QuotaExceededError';
}

function isDisplayCacheKey(value: unknown): value is DisplayCacheKey {
  if (typeof value !== 'object' || value === null) return false;
  const key = value as Partial<DisplayCacheKey>;
  return (
    typeof key.installation === 'string' &&
    key.installation.length > 0 &&
    typeof key.userId === 'string' &&
    key.userId.length > 0 &&
    (key.space === 'sources' || key.space === 'workshop' || key.space === 'hive') &&
    typeof key.queryKey === 'string' &&
    Number.isSafeInteger(key.generation) &&
    key.generation! >= 0 &&
    Number.isSafeInteger(key.permissionGeneration) &&
    key.permissionGeneration! >= 0 &&
    Number.isSafeInteger(key.deletionGeneration) &&
    key.deletionGeneration! >= 0 &&
    Number.isSafeInteger(key.schemaVersion) &&
    key.schemaVersion! >= 1 &&
    Number.isSafeInteger(key.watermark) &&
    key.watermark! >= 0 &&
    (key.layoutVersion === null || (Number.isSafeInteger(key.layoutVersion) && key.layoutVersion! >= 1))
  );
}

function isDisplayCacheRecord(value: unknown): value is DisplayCacheRecord<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<DisplayCacheRecord<unknown>>;
  return (
    isDisplayCacheKey(record.key) &&
    record.cacheKey === displayCacheKey(record.key) &&
    record.lookupKey === displayCacheLookupKey(record.key) &&
    Number.isSafeInteger(record.byteSize) &&
    record.byteSize! >= 0 &&
    Number.isSafeInteger(record.storedAtMs) &&
    Number.isSafeInteger(record.lastAccessedAtMs) &&
    Number.isSafeInteger(record.expiresAtMs) &&
    record.expiresAtMs! > record.storedAtMs!
  );
}

function latestPointerMismatches(record: unknown, lookupKey: string, cacheKey: string): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const candidate = record as { readonly cacheKey?: unknown; readonly lookupKey?: unknown };
  return (
    (typeof candidate.cacheKey === 'string' && candidate.cacheKey !== cacheKey) ||
    (typeof candidate.lookupKey === 'string' && candidate.lookupKey !== lookupKey)
  );
}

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
  private condition: DisplayCacheCondition | null = null;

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

  async put<T>(record: DisplayCacheRecord<T>): Promise<boolean> {
    if (this.condition !== null && !conditionAccepts(this.condition, record.key)) return false;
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

  async reconcile(installation: string, userId: string, descriptors: DisplayCacheDescriptors, nowMs: number): Promise<void> {
    const condition = displayCacheCondition(installation, userId, descriptors);
    this.condition = condition;
    for (const record of this.entries.values()) {
      if (!isDisplayCacheRecord(record) || record.expiresAtMs <= nowMs || !conditionAccepts(condition, record.key)) this.deleteEntry(record);
    }
  }

  async purge(input: DisplayCachePurgeInput): Promise<void> {
    for (const record of this.entries.values()) {
      if (!isDisplayCacheRecord(record) || purgeMatches(record, input)) this.deleteEntry(record);
    }
  }

  async evict(force: boolean): Promise<void> {
    const records = [...this.entries.values()].filter(isDisplayCacheRecord);
    let bytes = records.reduce((total, record) => total + record.byteSize, 0);
    if (!force && records.length <= CACHE_HIGH_RECORDS && bytes <= CACHE_HIGH_BYTES) return;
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

export class IndexedDbDisplayCacheBackend implements DisplayCacheBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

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

  async put<T>(record: DisplayCacheRecord<T>): Promise<boolean> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      const conditionRequest = latest.get(CACHE_CONDITION_KEY);
      let stored = false;
      conditionRequest.onsuccess = () => {
        const persistedCondition = conditionRequest.result as unknown;
        if (persistedCondition !== undefined && (!isDisplayCacheCondition(persistedCondition) || !conditionAccepts(persistedCondition, record.key))) return;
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

  async reconcile(installation: string, userId: string, descriptors: DisplayCacheDescriptors, nowMs: number): Promise<void> {
    const db = await this.open();
    const condition = displayCacheCondition(installation, userId, descriptors);
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      const store = transaction.objectStore(CACHE_STORE);
      const latest = transaction.objectStore(CACHE_LATEST_STORE);
      latest.put(condition);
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
      transaction.oncomplete = () => resolve();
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
        latest.clear();
        if (isDisplayCacheCondition(condition.result)) latest.put(condition.result);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise !== null) return this.dbPromise;
    this.dbPromise = this.openDatabase(false);
    return this.dbPromise;
  }

  private openDatabase(recovered: boolean): Promise<IDBDatabase> {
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
          'key.space',
          'key.generation',
          'key.permissionGeneration',
          'key.deletionGeneration',
        ]);
        database.createObjectStore(CACHE_LATEST_STORE, { keyPath: 'lookupKey' });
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
        if (!recovered && request.error?.name === 'VersionError') {
          const recovery = this.deleteDatabase().then(() => this.openDatabase(true));
          this.dbPromise = recovery;
          resolve(recovery);
          return;
        }
        reject(request.error);
      };
    });
  }

  private deleteDatabase(): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(CACHE_DATABASE);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('DISPLAY_CACHE_RESET_BLOCKED'));
    });
  }
}

export class IndexedDisplayCache {
  constructor(
    private readonly backend: DisplayCacheBackend,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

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

  async readMatching<T>(input: {
    readonly installation: string;
    readonly userId: string;
    readonly space: DisplayCacheSpace;
    readonly queryKey: string;
    readonly generation: number;
    readonly permissionGeneration: number;
    readonly deletionGeneration: number;
    readonly schemaVersion: number;
    readonly watermark: number;
  }): Promise<DisplayCacheRecord<T> | null> {
    const match = await this.backend.latest<T>(displayCacheLookupKey(input));
    if (match === null) return null;
    if (!isDisplayCacheRecord(match)) {
      if (typeof (match as Partial<DisplayCacheRecord<T>>).cacheKey === 'string') {
        await this.backend.delete([(match as Partial<DisplayCacheRecord<T>>).cacheKey!]);
      }
      return null;
    }
    return this.read<T>(match.key);
  }

  async write<T>(key: DisplayCacheKey, value: T): Promise<boolean> {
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
      stored = await this.backend.put(record);
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
      await this.backend.evict(true);
      try {
        stored = await this.backend.put(record);
      } catch (retryError) {
        if (!isQuotaExceeded(retryError)) throw retryError;
        await this.backend.clear();
        stored = await this.backend.put(record);
      }
    }
    if (stored) await this.backend.evict(false);
    return stored;
  }

  async reconcile(installation: string, userId: string, descriptors: DisplayCacheDescriptors): Promise<void> {
    const nowMs = this.nowMs();
    await this.backend.reconcile(installation, userId, descriptors, nowMs);
    await this.backend.evict(false);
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
