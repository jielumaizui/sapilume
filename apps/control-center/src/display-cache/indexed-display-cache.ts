export type DisplayCacheSpace = 'sources' | 'workshop' | 'hive';

export interface DisplayCacheKey {
  readonly installation: string;
  readonly userId: string;
  readonly space: DisplayCacheSpace;
  readonly generation: number;
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
  readonly schemaVersion: number;
  readonly watermark: number;
  readonly layoutVersion: number | null;
  readonly queryKey: string;
}

export interface DisplayCacheRecord<T> {
  readonly cacheKey: string;
  readonly lookupKey: string;
  readonly key: DisplayCacheKey;
  readonly value: T;
  readonly byteSize: number;
  readonly storedAtMs: number;
  readonly lastAccessedAtMs: number;
  readonly expiresAtMs: number;
}

export interface DisplayCacheDescriptor {
  readonly generation: number;
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
  readonly schemaVersion: number;
  readonly watermark: number;
}

export type DisplayCacheDescriptors = Readonly<Record<DisplayCacheSpace, DisplayCacheDescriptor>>;

export interface DisplayCacheBackend {
  get<T>(key: string): Promise<DisplayCacheRecord<T> | null>;
  latest<T>(lookupKey: string): Promise<DisplayCacheRecord<T> | null>;
  put<T>(record: DisplayCacheRecord<T>): Promise<void>;
  records(): Promise<DisplayCacheRecord<unknown>[]>;
  delete(keys: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}

const CACHE_DATABASE = 'sapilume-display-cache';
const CACHE_DATABASE_VERSION = 3;
const CACHE_OPEN_TIMEOUT_MS = 250;
const CACHE_STORE = 'records';
const CACHE_LATEST_STORE = 'latest';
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

  async get<T>(key: string): Promise<DisplayCacheRecord<T> | null> {
    return (this.entries.get(key) as DisplayCacheRecord<T> | undefined) ?? null;
  }

  async latest<T>(lookupKey: string): Promise<DisplayCacheRecord<T> | null> {
    const cacheKey = this.latestEntries.get(lookupKey);
    return cacheKey === undefined ? null : this.get<T>(cacheKey);
  }

  async put<T>(record: DisplayCacheRecord<T>): Promise<void> {
    this.entries.set(record.cacheKey, record);
    this.latestEntries.set(record.lookupKey, record.cacheKey);
  }

  async records(): Promise<DisplayCacheRecord<unknown>[]> {
    return [...this.entries.values()];
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const record = this.entries.get(key);
      this.entries.delete(key);
      if (record !== undefined && this.latestEntries.get(record.lookupKey) === key) {
        this.latestEntries.delete(record.lookupKey);
      }
    }
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.latestEntries.clear();
  }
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
      const transaction = db.transaction([CACHE_LATEST_STORE, CACHE_STORE], 'readonly');
      const pointer = transaction.objectStore(CACHE_LATEST_STORE).get(lookupKey);
      pointer.onerror = () => reject(pointer.error);
      pointer.onsuccess = () => {
        const cacheKey = (pointer.result as { cacheKey?: unknown } | undefined)?.cacheKey;
        if (typeof cacheKey !== 'string') {
          resolve(null);
          return;
        }
        const record = transaction.objectStore(CACHE_STORE).get(cacheKey);
        record.onerror = () => reject(record.error);
        record.onsuccess = () => resolve((record.result as DisplayCacheRecord<T> | undefined) ?? null);
      };
    });
  }

  async put<T>(record: DisplayCacheRecord<T>): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CACHE_STORE, CACHE_LATEST_STORE], 'readwrite');
      transaction.objectStore(CACHE_STORE).put(record);
      transaction.objectStore(CACHE_LATEST_STORE).put({
        lookupKey: record.lookupKey,
        cacheKey: record.cacheKey,
      });
      transaction.oncomplete = () => resolve();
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
      transaction.objectStore(CACHE_LATEST_STORE).clear();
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
    const accessed = { ...record, lastAccessedAtMs: nowMs };
    await this.backend.put(accessed);
    return accessed;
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

  async write<T>(key: DisplayCacheKey, value: T): Promise<void> {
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
    const existing = await this.records();
    await this.backend.delete(
      existing
        .filter(
          (entry) =>
            entry.expiresAtMs <= nowMs ||
            (entry.key.installation === key.installation &&
              entry.key.userId === key.userId &&
              entry.key.space === key.space &&
              (entry.key.generation !== key.generation ||
                entry.key.permissionGeneration !== key.permissionGeneration ||
                entry.key.deletionGeneration !== key.deletionGeneration ||
                entry.key.schemaVersion !== key.schemaVersion ||
                entry.key.watermark !== key.watermark)),
        )
        .map((entry) => entry.cacheKey),
    );
    try {
      await this.backend.put(record);
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
      await this.evict(true);
      try {
        await this.backend.put(record);
      } catch (retryError) {
        if (!isQuotaExceeded(retryError)) throw retryError;
        await this.backend.clear();
        await this.backend.put(record);
      }
    }
    await this.evict(false);
  }

  async reconcile(installation: string, userId: string, descriptors: DisplayCacheDescriptors): Promise<void> {
    const nowMs = this.nowMs();
    const records = await this.records();
    await this.backend.delete(
      records
        .filter((record) => {
          const descriptor = descriptors[record.key.space];
          return (
            record.expiresAtMs <= nowMs ||
            record.key.installation !== installation ||
            record.key.userId !== userId ||
            record.key.generation !== descriptor.generation ||
            record.key.permissionGeneration !== descriptor.permissionGeneration ||
            record.key.deletionGeneration !== descriptor.deletionGeneration ||
            record.key.schemaVersion !== descriptor.schemaVersion ||
            record.key.watermark !== descriptor.watermark
          );
        })
        .map((record) => record.cacheKey),
    );
    await this.evict(false);
  }

  async purge(input: {
    readonly installation: string;
    readonly userId: string;
    readonly space?: DisplayCacheSpace;
    readonly queryKey?: string;
    readonly generation?: number;
    readonly permissionGeneration?: number;
    readonly deletionGeneration?: number;
  }): Promise<void> {
    const records = await this.records();
    await this.backend.delete(
      records
        .filter(
          (record) =>
            record.key.installation === input.installation &&
            record.key.userId === input.userId &&
            (input.space === undefined || record.key.space === input.space) &&
            (input.queryKey === undefined || record.key.queryKey === input.queryKey) &&
            (input.generation === undefined || record.key.generation === input.generation) &&
            (input.permissionGeneration === undefined || record.key.permissionGeneration === input.permissionGeneration) &&
            (input.deletionGeneration === undefined || record.key.deletionGeneration === input.deletionGeneration),
        )
        .map((record) => record.cacheKey),
    );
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

  private async evict(force: boolean): Promise<void> {
    const records = await this.records();
    let bytes = records.reduce((total, record) => total + record.byteSize, 0);
    if (!force && records.length <= CACHE_HIGH_RECORDS && bytes <= CACHE_HIGH_BYTES) return;
    const ordered = records.slice().sort((left, right) => left.lastAccessedAtMs - right.lastAccessedAtMs || left.cacheKey.localeCompare(right.cacheKey));
    const targetRecords = force ? Math.floor(records.length / 2) : CACHE_LOW_RECORDS;
    const targetBytes = force ? Math.floor(bytes / 2) : CACHE_LOW_BYTES;
    const deleted: string[] = [];
    let count = records.length;
    for (const record of ordered) {
      if (count <= targetRecords && bytes <= targetBytes) break;
      deleted.push(record.cacheKey);
      count -= 1;
      bytes -= record.byteSize;
    }
    await this.backend.delete(deleted);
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
