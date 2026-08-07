import { describe, expect, it } from 'vitest';
import {
  InMemoryDisplayCacheBackend,
  IndexedDisplayCache,
  displayCacheKey,
  type DisplayCacheKey,
} from './indexed-display-cache';

const baseKey: DisplayCacheKey = {
  installation: 'sapilume.localhost:23117',
  projectId: 'project-1',
  space: 'sources',
  schemaVersion: 2,
  watermark: 4,
  permissionGeneration: 2,
  deletionGeneration: 1,
  layoutVersion: null,
  queryKey: null,
};

describe('versioned display cache', () => {
  it('keys every authority and layout version, and restores the newest concrete record per space', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    await cache.write(baseKey, { rows: ['first'] });
    const newer = { ...baseKey, watermark: 5 };
    await cache.write(newer, { rows: ['second'] });

    expect(displayCacheKey(baseKey)).not.toBe(displayCacheKey({ ...baseKey, permissionGeneration: 3 }));
    await expect(cache.readLatest<{ rows: string[] }>({
      installation: baseKey.installation,
      projectId: baseKey.projectId,
      space: baseKey.space,
    })).resolves.toMatchObject({ key: newer, value: { rows: ['second'] } });
  });

  it('does not leave an invalidated latest record available', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    await cache.write(baseKey, { rows: ['source'] });
    await cache.invalidate(baseKey);

    await expect(cache.readLatest({
      installation: baseKey.installation,
      projectId: baseKey.projectId,
      space: baseKey.space,
    })).resolves.toBeNull();
  });

  it('keeps bounded Hive tiles behind their own latest pointers', async () => {
    const cache = new IndexedDisplayCache(new InMemoryDisplayCacheBackend());
    const first = { ...baseKey, space: 'hive' as const, layoutVersion: 2, queryKey: '-1:1:-1:1' };
    const second = { ...first, queryKey: '2:4:2:4', watermark: 5 };
    await cache.write(first, { cells: ['first'] });
    await cache.write(second, { cells: ['second'] });

    await expect(cache.readLatest<{ cells: string[] }>({
      installation: first.installation,
      projectId: first.projectId,
      space: 'hive',
      queryKey: first.queryKey,
    })).resolves.toMatchObject({ key: first, value: { cells: ['first'] } });
  });
});
