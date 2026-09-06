import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { systemClient } from '../api/system-client';
import type { DisplayCacheSpace } from './display-cache-contract';
import { displayCache } from './indexed-display-cache';

interface CacheableResponse {
  readonly readModel: ControlCenterSession['readModels'][DisplayCacheSpace];
  readonly layoutVersion?: number;
}

interface CacheSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export function sessionCacheRevision(session: ControlCenterSession | null, space: DisplayCacheSpace): string {
  if (session === null) return 'no-session';
  const descriptor = session.readModels[space];
  return [
    session.installationId,
    session.userControl.userId,
    descriptor.displayCacheGeneration,
    descriptor.permissionGeneration,
    descriptor.deletionGeneration,
    descriptor.schemaVersion,
    descriptor.ownerWatermark,
  ].join(':');
}

export async function readCachedResponse<T extends CacheableResponse>(
  schema: CacheSchema<T>,
  space: DisplayCacheSpace,
  queryKey: string,
): Promise<{ readonly value: T } | null> {
  // A long-lived browser session is not proof that a cached generation is
  // still current. Confirm against the server immediately before every read.
  const confirmed = await systemClient.loadSession();
  await reconcileSessionCache(confirmed);
  const descriptor = confirmed.readModels[space];
  const record = await displayCache.readMatching<unknown>({
    installation: confirmed.installationId,
    userId: confirmed.userControl.userId,
    space,
    queryKey,
    generation: descriptor.displayCacheGeneration,
    permissionGeneration: descriptor.permissionGeneration,
    deletionGeneration: descriptor.deletionGeneration,
    schemaVersion: descriptor.schemaVersion,
    watermark: descriptor.ownerWatermark,
  });
  if (record === null) return null;
  const parsed = schema.safeParse(record.value);
  if (!parsed.success) {
    await displayCache.delete(record.key);
    return null;
  }
  return { value: parsed.data };
}

export function cacheResponse<T extends CacheableResponse>(
  session: ControlCenterSession,
  space: DisplayCacheSpace,
  queryKey: string,
  response: T,
): Promise<void> {
  if (response.readModel.readiness !== 'CURRENT') return Promise.resolve();
  return displayCache.write(
    {
      installation: session.installationId,
      userId: session.userControl.userId,
      space,
      queryKey,
      generation: response.readModel.displayCacheGeneration,
      permissionGeneration: response.readModel.permissionGeneration,
      deletionGeneration: response.readModel.deletionGeneration,
      schemaVersion: response.readModel.schemaVersion,
      watermark: response.readModel.ownerWatermark,
      layoutVersion: response.layoutVersion ?? null,
    },
    response,
  );
}

export async function reconcileSessionCache(session: ControlCenterSession): Promise<void> {
  await displayCache.reconcile(session.installationId, session.userControl.userId, {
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
  });
}

export async function purgeSessionCacheSpace(session: ControlCenterSession, space: DisplayCacheSpace): Promise<void> {
  try {
    await displayCache.purge({
      installation: session.installationId,
      userId: session.userControl.userId,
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
