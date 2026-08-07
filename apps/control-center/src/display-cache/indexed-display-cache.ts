/**
 * Versioned, disposable browser display cache. It never decides permission or
 * deletion eligibility: callers must replace it when the server's current
 * watermark/version facts disagree.
 */
export interface DisplayCacheKey {
  readonly installation: string;
  readonly projectId: string;
  readonly space: 'sources' | 'workshop' | 'hive';
  readonly schemaVersion: number;
  readonly watermark: number;
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
  readonly layoutVersion: number | null;
  /** Bounded view/filter identity; a cached Hive tile is not a universal map. */
  readonly queryKey: string | null;
}

export interface DisplayCacheRecord<T> {
  readonly key: DisplayCacheKey;
  readonly value: T;
  readonly storedAtMs: number;
}

export interface DisplayCacheScope {
  readonly installation: string;
  readonly projectId: string;
  readonly space: DisplayCacheKey['space'];
  /** Required for a bounded view such as a Hive tile. */
  readonly queryKey?: string | null;
}

export interface DisplayCacheBackend {
  get<T>(key: string): Promise<DisplayCacheRecord<T> | null>;
  put<T>(key: string, value: DisplayCacheRecord<T>): Promise<void>;
  delete(key: string): Promise<void>;
}

export function displayCacheKey(key: DisplayCacheKey): string {
  return [
    key.installation,
    key.projectId,
    key.space,
    key.schemaVersion,
    key.watermark,
    key.permissionGeneration,
    key.deletionGeneration,
    key.layoutVersion ?? 'none',
    key.queryKey ?? 'none',
  ].join('\u0000');
}

function latestDisplayCacheKey(scope: DisplayCacheScope): string {
  return [
    'latest',
    scope.installation,
    scope.projectId,
    scope.space,
    scope.queryKey ?? 'none',
  ].join('\u0000');
}

/** Node-test backend. Browser integration tests use IndexedDB itself. */
export class InMemoryDisplayCacheBackend implements DisplayCacheBackend {
  private readonly entries = new Map<string, DisplayCacheRecord<unknown>>();

  async get<T>(key: string): Promise<DisplayCacheRecord<T> | null> {
    return (this.entries.get(key) as DisplayCacheRecord<T> | undefined) ?? null;
  }

  async put<T>(key: string, value: DisplayCacheRecord<T>): Promise<void> {
    this.entries.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }
}

export class IndexedDbDisplayCacheBackend implements DisplayCacheBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

  async get<T>(key: string): Promise<DisplayCacheRecord<T> | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction('records', 'readonly').objectStore('records').get(key);
      request.onsuccess = () => resolve((request.result as DisplayCacheRecord<T> | undefined) ?? null);
      request.onerror = () => reject(request.error);
    });
  }

  async put<T>(key: string, value: DisplayCacheRecord<T>): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('records', 'readwrite');
      transaction.objectStore('records').put(value, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async delete(key: string): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('records', 'readwrite');
      transaction.objectStore('records').delete(key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise !== null) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('sapilume-display-cache', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('records')) {
          request.result.createObjectStore('records');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return this.dbPromise;
  }
}

export class IndexedDisplayCache {
  constructor(private readonly backend: DisplayCacheBackend) {}

  read<T>(key: DisplayCacheKey): Promise<DisplayCacheRecord<T> | null> {
    return this.backend.get<T>(displayCacheKey(key));
  }

  /** Restores only a concrete, versioned record; callers still revalidate it with Core. */
  async readLatest<T>(scope: DisplayCacheScope): Promise<DisplayCacheRecord<T> | null> {
    const pointer = await this.backend.get<DisplayCacheKey>(latestDisplayCacheKey(scope));
    if (pointer === null) return null;
    const key = pointer.value;
    if (
      key.installation !== scope.installation ||
      key.projectId !== scope.projectId ||
      key.space !== scope.space ||
      key.queryKey !== (scope.queryKey ?? null)
    ) {
      return null;
    }
    return this.read<T>(key);
  }

  async write<T>(key: DisplayCacheKey, value: T): Promise<void> {
    const storedAtMs = Date.now();
    await this.backend.put(displayCacheKey(key), { key, value, storedAtMs });
    await this.backend.put(
      latestDisplayCacheKey({
        installation: key.installation,
        projectId: key.projectId,
        space: key.space,
        queryKey: key.queryKey,
      }),
      { key, value: key, storedAtMs },
    );
  }

  async invalidate(key: DisplayCacheKey): Promise<void> {
    await this.backend.delete(displayCacheKey(key));
    const latestKey = latestDisplayCacheKey({
      installation: key.installation,
      projectId: key.projectId,
      space: key.space,
      queryKey: key.queryKey,
    });
    const pointer = await this.backend.get<DisplayCacheKey>(latestKey);
    if (pointer !== null && displayCacheKey(pointer.value) === displayCacheKey(key)) {
      await this.backend.delete(latestKey);
    }
  }
}

export const displayCache = new IndexedDisplayCache(new IndexedDbDisplayCacheBackend());
