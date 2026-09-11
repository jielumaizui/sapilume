export type DisplayCacheSpace = 'sources' | 'workshop' | 'hive';

export interface DisplayCacheKey {
  readonly installation: string;
  readonly userId: string;
  readonly sessionId: string;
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

export interface DisplayCachePurgeInput {
  readonly installation: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly space?: DisplayCacheSpace;
  readonly queryKey?: string;
  readonly generation?: number;
  readonly permissionGeneration?: number;
  readonly deletionGeneration?: number;
}

export interface DisplayCacheBackend {
  version(): Promise<number>;
  get<T>(key: string): Promise<DisplayCacheRecord<T> | null>;
  latest<T>(lookupKey: string): Promise<DisplayCacheRecord<T> | null>;
  touch<T>(key: string, lastAccessedAtMs: number): Promise<DisplayCacheRecord<T> | null>;
  put<T>(record: DisplayCacheRecord<T>, expectedVersion: number): Promise<boolean>;
  records(): Promise<DisplayCacheRecord<unknown>[]>;
  reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    nowMs: number,
    expectedVersion: number,
  ): Promise<number | null>;
  purge(input: DisplayCachePurgeInput): Promise<void>;
  evict(force: boolean): Promise<void>;
  delete(keys: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}
