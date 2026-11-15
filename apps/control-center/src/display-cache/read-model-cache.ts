import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { systemClient } from '../api/system-client';
import { sessionIdentity } from '../session/session-state';
import type { DisplayCacheKey, DisplayCacheSpace } from './display-cache-contract';
import { displayCache } from './indexed-display-cache';

interface CacheableResponse {
  readonly readModel: ControlCenterSession['readModels'][DisplayCacheSpace];
  readonly layoutVersion?: number;
}

interface CacheSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export type DisplayCacheProtection = Pick<
  DisplayCacheKey,
  'installation' | 'userId' | 'sessionId' | 'permissionGeneration' | 'deletionGeneration' | 'schemaVersion'
>;

export function cacheProtection(session: ControlCenterSession, space: DisplayCacheSpace): DisplayCacheProtection {
  const descriptor = session.readModels[space];
  return {
    installation: session.installationId,
    userId: session.userControl.userId,
    sessionId: session.sessionId,
    permissionGeneration: descriptor.permissionGeneration,
    deletionGeneration: descriptor.deletionGeneration,
    schemaVersion: descriptor.schemaVersion,
  };
}

export function responseMatchesProtection(response: CacheableResponse, protection: DisplayCacheProtection): boolean {
  return (
    response.readModel.permissionGeneration === protection.permissionGeneration &&
    response.readModel.deletionGeneration === protection.deletionGeneration &&
    response.readModel.schemaVersion === protection.schemaVersion
  );
}

export function sameCacheProtection(left: DisplayCacheProtection, right: DisplayCacheProtection): boolean {
  return (
    sameCacheIdentity(left, right) &&
    left.permissionGeneration === right.permissionGeneration &&
    left.deletionGeneration === right.deletionGeneration &&
    left.schemaVersion === right.schemaVersion
  );
}

export function sameCacheIdentity(left: DisplayCacheProtection, right: DisplayCacheProtection): boolean {
  return left.installation === right.installation && left.userId === right.userId && left.sessionId === right.sessionId;
}

function cacheKey<T extends CacheableResponse>(session: ControlCenterSession, space: DisplayCacheSpace, queryKey: string, response: T): DisplayCacheKey {
  return {
    installation: session.installationId,
    userId: session.userControl.userId,
    sessionId: session.sessionId,
    space,
    queryKey,
    generation: response.readModel.displayCacheGeneration,
    permissionGeneration: response.readModel.permissionGeneration,
    deletionGeneration: response.readModel.deletionGeneration,
    schemaVersion: response.readModel.schemaVersion,
    watermark: response.readModel.ownerWatermark,
    layoutVersion: response.layoutVersion ?? null,
  };
}

function sameReadModelDescriptor(left: CacheableResponse['readModel'], right: CacheableResponse['readModel']): boolean {
  return (
    left.displayCacheGeneration === right.displayCacheGeneration &&
    left.permissionGeneration === right.permissionGeneration &&
    left.deletionGeneration === right.deletionGeneration &&
    left.schemaVersion === right.schemaVersion &&
    left.ownerWatermark === right.ownerWatermark &&
    left.latestWrittenOwnerWatermark === right.latestWrittenOwnerWatermark &&
    left.readiness === right.readiness &&
    left.backlogCount === right.backlogCount &&
    left.lastErrorCode === right.lastErrorCode
  );
}

export function readCachedResponse<T extends CacheableResponse>(
  schema: CacheSchema<T>,
  space: DisplayCacheSpace,
  queryKey: string,
  signal?: AbortSignal,
): Promise<{ readonly protection: DisplayCacheProtection; readonly value: T | null }>;
export function readCachedResponse<T extends CacheableResponse>(
  schema: CacheSchema<T>,
  space: DisplayCacheSpace,
  queryKey: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly protection: DisplayCacheProtection; readonly value: readonly T[] | null }>;
export async function readCachedResponse<T extends CacheableResponse>(
  schema: CacheSchema<T>,
  space: DisplayCacheSpace,
  queryKey: string | readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly protection: DisplayCacheProtection; readonly value: T | readonly T[] | null }> {
  signal?.throwIfAborted();
  // Capture the CAS token before the authoritative network confirmation. An
  // unavailable optional cache still permits that confirmation and a network read.
  const version = await displayCache.version(signal).catch(() => null);
  signal?.throwIfAborted();
  const confirmed = await systemClient.loadSession();
  signal?.throwIfAborted();
  const protection = cacheProtection(confirmed, space);
  if (version === null) return { protection, value: null };
  const adoptedVersion = await reconcileSessionCache(confirmed, version, signal).catch(() => null);
  signal?.throwIfAborted();
  if (adoptedVersion === null) return { protection, value: null };
  const descriptor = confirmed.readModels[space];
  const records = await Promise.all(
    (typeof queryKey === 'string' ? [queryKey] : queryKey).map(async (key) => {
      signal?.throwIfAborted();
      const record = await displayCache.readMatching<unknown>(
        { ...protection, space, queryKey: key, generation: descriptor.displayCacheGeneration, watermark: descriptor.ownerWatermark },
        adoptedVersion,
        signal,
      );
      signal?.throwIfAborted();
      if (record === null) return null;
      const parsed = schema.safeParse(record.value);
      if (!parsed.success || !sameReadModelDescriptor(parsed.data.readModel, descriptor)) {
        await displayCache.delete(record.key, signal);
        signal?.throwIfAborted();
        return null;
      }
      return parsed.data;
    }),
  ).catch(() => null);
  signal?.throwIfAborted();
  if (records === null) return { protection, value: null };
  const currentVersion = await displayCache.version(signal).catch(() => null);
  signal?.throwIfAborted();
  if (currentVersion !== adoptedVersion || records.some((record) => record === null)) return { protection, value: null };
  return { protection, value: typeof queryKey === 'string' ? (records[0] ?? null) : records.filter((record) => record !== null) };
}

export async function cacheResponse<T extends CacheableResponse>(
  session: ControlCenterSession,
  space: DisplayCacheSpace,
  queryKey: string,
  response: T,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (response.readModel.readiness !== 'CURRENT') return;
  const key = cacheKey(session, space, queryKey, response);
  const initialVersion = await displayCache.version(signal);
  signal?.throwIfAborted();
  if (await displayCache.write(key, response, initialVersion, signal)) return;
  signal?.throwIfAborted();

  const version = await displayCache.version(signal);
  signal?.throwIfAborted();
  const confirmed = await systemClient.loadSession();
  signal?.throwIfAborted();
  const adoptedVersion = await reconcileSessionCache(confirmed, version, signal);
  signal?.throwIfAborted();
  if (adoptedVersion === null) return;
  if (sessionIdentity(confirmed) !== sessionIdentity(session) || !sameReadModelDescriptor(confirmed.readModels[space], response.readModel)) {
    return;
  }
  await displayCache.write(key, response, adoptedVersion, signal);
}

export async function reconcileSessionCache(session: ControlCenterSession, expectedVersion: number, signal?: AbortSignal): Promise<number | null> {
  signal?.throwIfAborted();
  return displayCache.reconcile(
    session.installationId,
    session.userControl.userId,
    session.sessionId,
    {
      sources: {
        generation: session.readModels.sources.displayCacheGeneration,
        permissionGeneration: session.readModels.sources.permissionGeneration,
        deletionGeneration: session.readModels.sources.deletionGeneration,
        schemaVersion: session.readModels.sources.schemaVersion,
        watermark: session.readModels.sources.ownerWatermark,
      },
      workshop: {
        generation: session.readModels.workshop.displayCacheGeneration,
        permissionGeneration: session.readModels.workshop.permissionGeneration,
        deletionGeneration: session.readModels.workshop.deletionGeneration,
        schemaVersion: session.readModels.workshop.schemaVersion,
        watermark: session.readModels.workshop.ownerWatermark,
      },
      hive: {
        generation: session.readModels.hive.displayCacheGeneration,
        permissionGeneration: session.readModels.hive.permissionGeneration,
        deletionGeneration: session.readModels.hive.deletionGeneration,
        schemaVersion: session.readModels.hive.schemaVersion,
        watermark: session.readModels.hive.ownerWatermark,
      },
    },
    expectedVersion,
    signal,
  );
}

export async function purgeSessionCacheSpace(session: ControlCenterSession, space: DisplayCacheSpace): Promise<void> {
  try {
    await displayCache.purge({
      installation: session.installationId,
      userId: session.userControl.userId,
      sessionId: session.sessionId,
      space,
    });
  } catch (error) {
    try {
      await displayCache.clear();
    } catch {
      throw error;
    }
  }
}
