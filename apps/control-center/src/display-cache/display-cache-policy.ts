import type {
  DisplayCacheDescriptor,
  DisplayCacheDescriptors,
  DisplayCacheKey,
  DisplayCacheMetadata,
  DisplayCachePurgeInput,
  DisplayCacheRecord,
  DisplayCacheSpace,
} from './display-cache-contract';

export const CACHE_CONDITION_KEY = '\u0000sapilume-display-cache-condition';
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const CACHE_MAX_RECORDS = 2_048;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const CACHE_HIGH_RECORDS = Math.floor(CACHE_MAX_RECORDS * 0.75);
export const CACHE_LOW_RECORDS = Math.floor(CACHE_MAX_RECORDS * 0.5);
export const CACHE_HIGH_BYTES = Math.floor(CACHE_MAX_BYTES * 0.75);
export const CACHE_LOW_BYTES = Math.floor(CACHE_MAX_BYTES * 0.5);
export const CACHE_ENTRY_MAX_BYTES: Readonly<Record<DisplayCacheSpace, number>> = {
  sources: 512 * 1024,
  workshop: 512 * 1024,
  hive: 2 * 1024 * 1024,
};

export interface DisplayCacheCondition {
  readonly lookupKey: typeof CACHE_CONDITION_KEY;
  readonly kind: 'DISPLAY_CACHE_CONDITION';
  readonly version: number;
  readonly snapshot: {
    readonly installation: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly descriptors: DisplayCacheDescriptors;
  } | null;
}

export const INITIAL_CACHE_CONDITION: DisplayCacheCondition = {
  lookupKey: CACHE_CONDITION_KEY,
  kind: 'DISPLAY_CACHE_CONDITION',
  version: 1,
  snapshot: null,
};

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
  const metadata = value as Partial<DisplayCacheCondition>;
  if (
    metadata.lookupKey !== CACHE_CONDITION_KEY ||
    metadata.kind !== 'DISPLAY_CACHE_CONDITION' ||
    !Number.isSafeInteger(metadata.version) ||
    metadata.version! < 1
  )
    return false;
  if (metadata.snapshot === null) return true;
  if (typeof metadata.snapshot !== 'object' || metadata.snapshot === null) return false;
  const condition = metadata.snapshot;
  return (
    typeof condition.installation === 'string' &&
    condition.installation.length > 0 &&
    typeof condition.userId === 'string' &&
    condition.userId.length > 0 &&
    typeof condition.sessionId === 'string' &&
    condition.sessionId.length > 0 &&
    typeof condition.descriptors === 'object' &&
    condition.descriptors !== null &&
    isDisplayCacheDescriptor(condition.descriptors.sources) &&
    isDisplayCacheDescriptor(condition.descriptors.workshop) &&
    isDisplayCacheDescriptor(condition.descriptors.hive)
  );
}

export function displayCacheCondition(
  installation: string,
  userId: string,
  sessionId: string,
  descriptors: DisplayCacheDescriptors,
  version: number,
): DisplayCacheCondition {
  return {
    lookupKey: CACHE_CONDITION_KEY,
    kind: 'DISPLAY_CACHE_CONDITION',
    version,
    snapshot: { installation, userId, sessionId, descriptors: structuredClone(descriptors) },
  };
}

export function conditionVersion(value: unknown): number {
  if (!isDisplayCacheCondition(value)) throw new Error('DISPLAY_CACHE_CONDITION_INVALID');
  if (value.version === Number.MAX_SAFE_INTEGER) throw new Error('DISPLAY_CACHE_VERSION_EXHAUSTED');
  return value.version;
}

export function advanceCondition(value: unknown): DisplayCacheCondition {
  const version = conditionVersion(value);
  return {
    lookupKey: CACHE_CONDITION_KEY,
    kind: 'DISPLAY_CACHE_CONDITION',
    version: version + 1,
    snapshot: (value as DisplayCacheCondition).snapshot,
  };
}

export function descriptorMatches(key: DisplayCacheKey, descriptor: DisplayCacheDescriptor): boolean {
  return (
    key.generation === descriptor.generation &&
    key.permissionGeneration === descriptor.permissionGeneration &&
    key.deletionGeneration === descriptor.deletionGeneration &&
    key.schemaVersion === descriptor.schemaVersion &&
    key.watermark === descriptor.watermark
  );
}

export function conditionAccepts(condition: DisplayCacheCondition, key: DisplayCacheKey): boolean {
  const snapshot = condition.snapshot;
  return (
    snapshot !== null &&
    snapshot.installation === key.installation &&
    snapshot.userId === key.userId &&
    snapshot.sessionId === key.sessionId &&
    descriptorMatches(key, snapshot.descriptors[key.space])
  );
}

export function purgeMatches(record: DisplayCacheMetadata, input: DisplayCachePurgeInput): boolean {
  return (
    record.key.installation === input.installation &&
    record.key.userId === input.userId &&
    record.key.sessionId === input.sessionId &&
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
    key.sessionId,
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

export function displayCacheLookupKey(key: Omit<DisplayCacheKey, 'layoutVersion'>): string {
  return [
    key.installation,
    key.userId,
    key.sessionId,
    key.space,
    key.queryKey,
    key.generation,
    key.permissionGeneration,
    key.deletionGeneration,
    key.schemaVersion,
    key.watermark,
  ].join('\u0000');
}

export function encodedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function isQuotaExceeded(error: unknown): boolean {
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
    typeof key.sessionId === 'string' &&
    key.sessionId.length > 0 &&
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

export function isDisplayCacheMetadata(value: unknown): value is DisplayCacheMetadata {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<DisplayCacheMetadata>;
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

export function isDisplayCacheRecord(value: unknown): value is DisplayCacheRecord<unknown> {
  return isDisplayCacheMetadata(value);
}

export function latestPointerMismatches(record: unknown, lookupKey: string, cacheKey: string): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const candidate = record as { readonly cacheKey?: unknown; readonly lookupKey?: unknown };
  return (
    (typeof candidate.cacheKey === 'string' && candidate.cacheKey !== cacheKey) ||
    (typeof candidate.lookupKey === 'string' && candidate.lookupKey !== lookupKey)
  );
}
