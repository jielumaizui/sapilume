import assert from 'node:assert/strict';
import { isAbsolute, relative, resolve } from 'node:path';
import test from 'node:test';
import { workspaceTestCache } from '../vitest.workspace-cache.ts';

test('keeps explicit caches inside the selected root and separates checkouts and configurations', () => {
  const root = resolve(process.env.TEMP ?? '/tmp', 'vitest-cache-selection');
  const first = workspaceTestCache('file:///checkout-one/apps/core/vitest.config.ts', root).cacheDir;
  const second = workspaceTestCache('file:///checkout-two/apps/core/vitest.config.ts', root).cacheDir;
  const performance = workspaceTestCache('file:///checkout-one/apps/core/vitest.performance.config.ts', root).cacheDir;
  assert.ok(isAbsolute(first));
  assert.ok(!relative(root, first).startsWith('..'));
  assert.equal(first, workspaceTestCache('file:///checkout-one/apps/core/vitest.config.ts', root).cacheDir);
  assert.notEqual(first, second);
  assert.notEqual(first, performance);
  assert.throws(() => workspaceTestCache('file:///checkout/vitest.config.ts', 'relative'), /must be absolute/);
});
