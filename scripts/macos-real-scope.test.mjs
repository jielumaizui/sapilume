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
  assert.deepEqual(first.childProcesses.slice(0, 3), [
    {
      cell: 'shared-preflight',
      executable: input.nodeExecutable,
      arguments: [input.pnpmEntrypoint, '--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.macos-real.config.ts'],
    },
    {
      cell: 'core-lifecycle-search-safety',
      executable: input.nodeExecutable,
      arguments: [
        input.pnpmEntrypoint,
        '--filter',
        '@sapilume/core',
        'exec',
        'vitest',
        'run',
        'src/adapters/loopback-http/judgment-routes.test.ts',
        'src/adapters/sqlite/judgment-feedback.integration.test.ts',
        'src/modules/source-evidence/external-evidence-search.test.ts',
        'src/adapters/external-search/public-web-transport.test.ts',
      ],
    },
    {
      cell: 'control-center-render-a11y',
      executable: input.nodeExecutable,
      arguments: [input.pnpmEntrypoint, 'test:e2e'],
    },
  ]);
  assert.deepEqual(
    first.childProcesses.map(({ cell }) => cell),
    ['shared-preflight', 'core-lifecycle-search-safety', 'control-center-render-a11y', 'claude-code', 'codex', 'openclaw', 'hermes', 'opencode', 'cline'],
  );
  const installerByAgent = {
    'claude-code': 'claude-code-hook-installer.test.ts',
    codex: 'codex-plugin-installer.test.ts',
    openclaw: 'openclaw-public-config-plugin-installer.test.ts',
    hermes: 'hermes-plugin-installer.test.ts',
    opencode: 'opencode-plugin-installer.test.ts',
    cline: 'cline-plugin-installer.test.ts',
  };
  for (const command of first.childProcesses.slice(3)) {
    assert.ok(command.arguments.some((argument) => argument.endsWith(`${command.cell}-native-history-source.test.ts`)));
    assert.ok(command.arguments.some((argument) => argument.endsWith(installerByAgent[command.cell])));
    assert.ok(command.arguments.includes('src/adapters/agent-connector/agent-connector-binding.integration.test.ts'));
    assert.ok(command.arguments.includes('src/adapters/sqlite/judgment-feedback.integration.test.ts'));
  }
  assert.equal(new Set(first.childProcesses.map(({ arguments: args }) => JSON.stringify(args))).size, first.childProcesses.length);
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
