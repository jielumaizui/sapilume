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

export interface DisplayCacheMetadata {
  readonly cacheKey: string;
  readonly lookupKey: string;
  readonly key: DisplayCacheKey;
  readonly byteSize: number;
  readonly storedAtMs: number;
  readonly lastAccessedAtMs: number;
  readonly expiresAtMs: number;
}

export interface DisplayCacheRecord<T> extends DisplayCacheMetadata {
  readonly value: T;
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
  version(signal?: AbortSignal): Promise<number>;
  get<T>(key: string, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null>;
  latest<T>(lookupKey: string, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null>;
  touch<T>(key: string, lastAccessedAtMs: number, signal?: AbortSignal): Promise<DisplayCacheRecord<T> | null>;
  put<T>(record: DisplayCacheRecord<T>, expectedVersion: number, signal?: AbortSignal): Promise<boolean>;
  metadata(): Promise<DisplayCacheMetadata[]>;
  reconcile(
    installation: string,
    userId: string,
    sessionId: string,
    descriptors: DisplayCacheDescriptors,
    nowMs: number,
    expectedVersion: number,
    signal?: AbortSignal,
  ): Promise<number | null>;
  purge(input: DisplayCachePurgeInput): Promise<void>;
  evict(force: boolean, signal?: AbortSignal): Promise<void>;
  delete(keys: readonly string[], signal?: AbortSignal): Promise<void>;
  clear(signal?: AbortSignal): Promise<void>;
}
