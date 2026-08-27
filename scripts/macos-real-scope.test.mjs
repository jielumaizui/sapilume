import assert from 'node:assert/strict';
import { posix as macosPath } from 'node:path';
import test from 'node:test';

import { authorizeMacosRealExecution, buildMacosRealPlan } from './macos-real-scope.mjs';

const input = {
  platform: 'darwin',
  uid: 501,
  repositoryRoot: '/opt/sapilume',
  productCommit: 'e559a9549c8fa5956edc6daadf085887680abdb5',
  nodeExecutable: '/opt/node/bin/node',
  pnpmEntrypoint: '/opt/pnpm/bin/pnpm.cjs',
  temporaryParent: '/private/tmp',
  tempRoot: '/private/tmp/sapilume-macos-real-e559a954',
  launchdLabel: 'com.sapilume.core.test.e559a954',
};

test('binds the exact product SHA, every macOS-real object and child executable to one deterministic plan digest', () => {
  const first = buildMacosRealPlan(input);
  const second = buildMacosRealPlan(input);
  assert.deepEqual(second, first);
  assert.match(first.planDigest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(first.productCommit, input.productCommit);
  assert.notEqual(buildMacosRealPlan({ ...input, productCommit: '0'.repeat(40) }).planDigest, first.planDigest);
  assert.equal(first.keychainPath, macosPath.join(input.tempRoot, 'isolated-test.keychain-db'));
  assert.equal(first.plistPath, macosPath.join(input.tempRoot, 'Library', 'LaunchAgents', `${input.launchdLabel}.plist`));
  assert.equal(first.launchdTarget, `gui/${input.uid}/${input.launchdLabel}`);
  assert.deepEqual(first.childProcess, {
    executable: input.nodeExecutable,
    arguments: [input.pnpmEntrypoint, '--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.macos-real.config.ts'],
  });
});

test('requires the exact reviewed plan digest and opt-in at execution time', () => {
  const plan = buildMacosRealPlan(input);
  assert.throws(() => authorizeMacosRealExecution(plan, undefined, {}), /explicit opt-in/u);
  assert.throws(() => authorizeMacosRealExecution(plan, `sha256:${'0'.repeat(64)}`, { SAPILUME_ALLOW_MACOS_REAL_TESTS: '1' }), /digest differs/u);
  assert.doesNotThrow(() =>
    authorizeMacosRealExecution(plan, plan.planDigest, {
      SAPILUME_ALLOW_MACOS_REAL_TESTS: '1',
    }),
  );
});

test('rejects a broad temporary root or a production launchd label', () => {
  assert.throws(() => buildMacosRealPlan({ ...input, productCommit: 'e559a954' }), /exact 40-character Git SHA/u);
  assert.throws(() => buildMacosRealPlan({ ...input, repositoryRoot: 'relative/repository' }), /absolute macOS path/u);
  assert.throws(() => buildMacosRealPlan({ ...input, tempRoot: input.temporaryParent }), /dedicated leaf/u);
  assert.throws(() => buildMacosRealPlan({ ...input, launchdLabel: 'com.sapilume.core' }), /test namespace/u);
});
