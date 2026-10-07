import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

/** Isolates each checkout/configuration without writing through dependency links. */
export function workspaceTestCache(configUrl: string, root = process.env.SAPILUME_TEST_CACHE_ROOT): { readonly cacheDir?: string } {
  if (root === undefined) return {};
  if (!isAbsolute(root)) throw new Error('SAPILUME_TEST_CACHE_ROOT must be absolute');
  return { cacheDir: join(root, 'vitest', createHash('sha256').update(configUrl).digest('hex')) };
}
