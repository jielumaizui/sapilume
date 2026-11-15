import type { DisplayCacheMetadata, DisplayCacheRecord } from './display-cache-contract';
import { advanceCondition, CACHE_CONDITION_KEY, isDisplayCacheMetadata } from './display-cache-policy';

export const CACHE_METADATA_INDEX = 'maintenanceMetadata';
export const CACHE_METADATA_FIELDS = [
  'lookupKey',
  'key.installation',
  'key.userId',
  'key.sessionId',
  'key.space',
  'key.queryKey',
  'key.generation',
  'key.permissionGeneration',
  'key.deletionGeneration',
  'key.schemaVersion',
  'key.watermark',
  'key.layoutVersion',
  'byteSize',
  'storedAtMs',
  'lastAccessedAtMs',
  'expiresAtMs',
];

// Only the persisted representation uses zero; the public key and its encoding retain null/none.
export function encodeIndexedRecord<T>(record: DisplayCacheRecord<T>) {
  return { ...record, key: { ...record.key, layoutVersion: record.key.layoutVersion ?? 0 } };
}

export function decodeIndexedRecord<T>(value: unknown): DisplayCacheRecord<T> | null {
  if (value === undefined) return null;
  if (typeof value !== 'object' || value === null) return value as DisplayCacheRecord<T> | null;
  const record = value as DisplayCacheRecord<T>;
  if (typeof record.key !== 'object' || record.key === null) return record;
  return { ...record, key: { ...record.key, layoutVersion: record.key.layoutVersion === 0 ? null : record.key.layoutVersion } };
}

function decodeIndexedMetadata(indexKey: IDBValidKey, primaryKey: IDBValidKey): DisplayCacheMetadata | null {
  if (!Array.isArray(indexKey) || indexKey.length !== CACHE_METADATA_FIELDS.length) return null;
  const [
    lookupKey,
    installation,
    userId,
    sessionId,
    space,
    queryKey,
    generation,
    permissionGeneration,
    deletionGeneration,
    schemaVersion,
    watermark,
    layoutVersion,
    byteSize,
    storedAtMs,
    lastAccessedAtMs,
    expiresAtMs,
  ] = indexKey;
  const metadata = {
    cacheKey: primaryKey,
    lookupKey,
    key: {
      installation,
      userId,
      sessionId,
      space,
      queryKey,
      generation,
      permissionGeneration,
      deletionGeneration,
      schemaVersion,
      watermark,
      layoutVersion: layoutVersion === 0 ? null : layoutVersion,
    },
    byteSize,
    storedAtMs,
    lastAccessedAtMs,
    expiresAtMs,
  };
  return isDisplayCacheMetadata(metadata) ? metadata : null;
}

/** Collect the finite key cursor before any caller moves/deletes index keys. No record body is read. */
export function readIndexedMetadata(
  store: IDBObjectStore,
  latest: IDBObjectStore,
  fail: (error: unknown) => void,
  accept: (metadata: DisplayCacheMetadata[] | null) => void,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) return;
  const metadata: DisplayCacheMetadata[] = [];
  let count: number | undefined;
  let ended = false;
  let dirty = false;
  const finish = () => {
    if (signal?.aborted || !ended || count === undefined) return;
    try {
      if (!dirty && count === metadata.length) {
        accept(metadata);
        return;
      }
      // Missing compound fields are not indexed. Discard all rebuildable rows and pointers,
      // preserving the original condition snapshot and advancing its CAS version once.
      const request = latest.get(CACHE_CONDITION_KEY);
      request.onsuccess = () => {
        if (signal?.aborted) return;
        try {
          const next = advanceCondition(request.result);
          store.clear();
          latest.clear();
          latest.put(next);
          accept(null);
        } catch (error) {
          fail(error);
        }
      };
    } catch (error) {
      fail(error);
    }
  };
  const request = store.count();
  request.onsuccess = () => {
    if (signal?.aborted) return;
    count = request.result;
    finish();
  };
  if (!store.indexNames.contains(CACHE_METADATA_INDEX)) {
    dirty = true;
    ended = true;
    return;
  }
  const cursor = store.index(CACHE_METADATA_INDEX).openKeyCursor();
  cursor.onsuccess = () => {
    if (signal?.aborted) return;
    try {
      const entry = cursor.result;
      if (entry === null) {
        ended = true;
        finish();
        return;
      }
      const decoded = decodeIndexedMetadata(entry.key, entry.primaryKey);
      if (decoded === null) dirty = true;
      else metadata.push(decoded);
      entry.continue();
    } catch (error) {
      fail(error);
    }
  };
}
