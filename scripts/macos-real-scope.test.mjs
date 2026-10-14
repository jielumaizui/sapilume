import assert from 'node:assert/strict';
import { posix as macosPath } from 'node:path';
import test from 'node:test';

import {
  assertMacosPlatformCandidate,
  authorizeMacosRealExecution,
  buildMacosRealPlan,
  runMacosAgentVersionProbe,
  verifyMacosAgentVersion,
} from './macos-real-scope.mjs';

const input = {
  platform: 'darwin',
  uid: 501,
  repositoryRoot: '/opt/sapilume',
  productCommit: 'e559a9549c8fa5956edc6daadf085887680abdb5',
  blueprintCommit: 'a'.repeat(40),
  architecture: 'arm64',
  osVersion: '15.7.4',
  osBuild: '24G517',
  nodeExecutable: '/opt/node/bin/node',
  verifiedNodeArchive: '/opt/node/node-v24.19.0-darwin-arm64.tar.xz',
  verifiedHeadersArchive: '/opt/node/node-v24.19.0-headers.tar.gz',
  playwrightBrowsersPath: '/opt/playwright-browsers',
  temporaryParent: '/private/tmp',
  tempRoot: '/private/tmp/sapilume-macos-real-e559a954',
  nativeAgentRoot: '/private/tmp/sapilume-macos-real-agents-e559a954',
  launchdLabel: 'com.sapilume.core.test.e559a954',
  openCodeDependenciesLockSha256: 'd'.repeat(64),
};

test('binds the exact product SHA, every macOS-real object and child executable to one deterministic plan digest', () => {
  const lockedPnpm = (...args) => [
    '/opt/sapilume/scripts/run-locked-pnpm.mjs',
    '--node-archive',
    input.verifiedNodeArchive,
    '--node-headers-archive',
    input.verifiedHeadersArchive,
    '--',
    ...args,
  ];
  const first = buildMacosRealPlan(input);
  const second = buildMacosRealPlan(input);
  assert.deepEqual(second, first);
  assert.match(first.planDigest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(first.productCommit, input.productCommit);
  assert.equal(first.blueprintCommit, input.blueprintCommit);
  assert.equal(first.architecture, input.architecture);
  assert.equal(first.osVersion, input.osVersion);
  assert.equal(first.osBuild, input.osBuild);
  assert.equal(first.nativeAgentRoot, input.nativeAgentRoot);
  assert.equal(first.verifiedNodeArchive, input.verifiedNodeArchive);
  assert.equal(first.verifiedHeadersArchive, input.verifiedHeadersArchive);
  assert.equal(first.playwrightBrowsersPath, input.playwrightBrowsersPath);
  assert.notEqual(buildMacosRealPlan({ ...input, productCommit: '0'.repeat(40) }).planDigest, first.planDigest);
  for (const changed of [
    { blueprintCommit: 'b'.repeat(40) },
    { architecture: 'x64' },
    { osVersion: '15.7.5' },
    { osBuild: '24G518' },
    { verifiedNodeArchive: '/opt/other/node-v24.19.0-darwin-arm64.tar.xz' },
    { verifiedHeadersArchive: '/opt/other/node-v24.19.0-headers.tar.gz' },
    { playwrightBrowsersPath: '/opt/other/playwright-browsers' },
  ])
    assert.notEqual(buildMacosRealPlan({ ...input, ...changed }).planDigest, first.planDigest);
  assert.equal(first.keychainPath, macosPath.join(input.tempRoot, 'isolated-test.keychain-db'));
  assert.equal(first.plistPath, macosPath.join(input.tempRoot, 'Library', 'LaunchAgents', `${input.launchdLabel}.plist`));
  assert.equal(first.launchdTarget, `gui/${input.uid}/${input.launchdLabel}`);
  assert.deepEqual(first.childProcesses.slice(0, 3), [
    {
      cell: 'shared-preflight',
      executable: input.nodeExecutable,
      arguments: lockedPnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.macos-real.config.ts'),
    },
    {
      cell: 'core-lifecycle-search-safety',
      executable: input.nodeExecutable,
      arguments: lockedPnpm(
        '--filter',
        '@sapilume/core',
        'exec',
        'vitest',
        'run',
        'src/adapters/loopback-http/judgment-routes.test.ts',
        'src/adapters/sqlite/judgment-feedback.integration.test.ts',
        'src/modules/source-evidence/external-evidence-search.test.ts',
        'src/adapters/external-search/public-web-transport.test.ts',
        'src/adapters/capability-runtime/quickjs-runtime.test.ts',
        'src/adapters/capability-runtime/quickjs-child.integration.test.ts',
        'src/adapters/capability-runtime/quickjs-packaged-runtime.test.ts',
        'src/adapters/capability-runtime/quickjs-bootstrap.test.ts',
        'src/modules/action/action-lifecycle.test.ts',
        'src/support/request-quiescence.test.ts',
        'src/composition/backup-restore.test.ts',
        'src/modules/evolution/capability-learning-lifecycle.test.ts',
      ),
    },
    {
      cell: 'control-center-render-a11y',
      executable: input.nodeExecutable,
      arguments: lockedPnpm('test:e2e'),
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
  const versionByAgent = {
    'claude-code': ['claude', '2.1.299'],
    codex: ['codex', '0.162.1'],
    openclaw: ['openclaw', '2026.10.3'],
    hermes: ['hermes', '0.22.0'],
    opencode: ['opencode', '1.19.0'],
    cline: ['cline', '3.0.71'],
  };
  for (const command of first.childProcesses.slice(3)) {
    assert.deepEqual(
      [command.nativeExecutable, command.nativeVersion],
      [macosPath.join(input.nativeAgentRoot, command.cell, 'bin', versionByAgent[command.cell][0]), versionByAgent[command.cell][1]],
    );
    assert.ok(command.arguments.some((argument) => argument.endsWith(`${command.cell}-native-history-source.test.ts`)));
    assert.ok(command.arguments.includes(`src/platform/macos-native-${command.cell}.integration.test.ts`));
    assert.ok(command.arguments.some((argument) => argument.endsWith(installerByAgent[command.cell])));
    assert.ok(command.arguments.includes('src/adapters/agent-connector/agent-connector-binding.integration.test.ts'));
    assert.equal(command.arguments.includes('src/adapters/agent-connector/agent-connector-capability-exchange.test.ts'), command.cell === 'codex');
    assert.ok(command.arguments.includes('src/adapters/sqlite/judgment-feedback.integration.test.ts'));
  }
  assert.equal(new Set(first.childProcesses.map(({ arguments: args }) => JSON.stringify(args))).size, first.childProcesses.length);
});

test('binds P6 platform execution to the completed local candidate and never borrows the historical P5 candidate', () => {
  const tree = 'c'.repeat(40);
  const manifest = {
    status: {
      current_product_head: input.productCommit,
      p6_execution: {
        local_slice_status: { '07': 'IMPLEMENTED' },
        local_slice_receipts: { '07': { resulting_product_commit: input.productCommit, tested_product_tree: tree } },
      },
      p5_execution: { p5_09_tracks: { platform: { tested_product_commit: 'd'.repeat(40), tested_product_tree: 'e'.repeat(40) } } },
    },
  };
  assert.doesNotThrow(() => assertMacosPlatformCandidate(manifest, input.productCommit, tree));
  assert.throws(() => assertMacosPlatformCandidate(manifest, 'd'.repeat(40), 'e'.repeat(40)), /exact current platform candidate/u);
  assert.throws(() => assertMacosPlatformCandidate(manifest, input.productCommit, 'f'.repeat(40)), /exact current platform candidate/u);
  manifest.status.p6_execution.local_slice_status['07'] = 'IN_PROGRESS';
  assert.throws(() => assertMacosPlatformCandidate(manifest, input.productCommit, tree), /exact current platform candidate/u);
});

test('admits only the latest P6 repair candidate and its exact tree', () => {
  const original = { resulting_product_commit: 'a'.repeat(40), tested_product_tree: 'b'.repeat(40) };
  const first = { resulting_product_commit: 'c'.repeat(40), product_tree: 'd'.repeat(40) };
  const latest = { resulting_product_commit: 'e'.repeat(40), product_tree: 'f'.repeat(40) };
  const manifest = {
    status: {
      current_product_head: latest.resulting_product_commit,
      p6_execution: {
        local_slice_status: { '07': 'IMPLEMENTED' },
        local_slice_receipts: { '07': original },
        repair_candidates: [first, latest],
      },
    },
  };
  const before = structuredClone(manifest);
  assert.doesNotThrow(() => assertMacosPlatformCandidate(manifest, latest.resulting_product_commit, latest.product_tree));
  assert.deepEqual(manifest, before);
  for (const [commit, tree] of [
    [original.resulting_product_commit, original.tested_product_tree],
    [first.resulting_product_commit, first.product_tree],
    [latest.resulting_product_commit, first.product_tree],
  ]) {
    assert.throws(() => assertMacosPlatformCandidate(manifest, commit, tree), /exact current platform candidate/u);
  }
  for (const repairs of [null, {}, [first, null], [first, { ...latest, product_tree: undefined }]]) {
    const invalid = structuredClone(manifest);
    invalid.status.p6_execution.repair_candidates = repairs;
    assert.throws(() => assertMacosPlatformCandidate(invalid, latest.resulting_product_commit, latest.product_tree), /MACOS_REAL_SCOPE_INVALID/u);
  }
  manifest.status.p6_execution.local_slice_status['07'] = 'IN_PROGRESS';
  assert.throws(() => assertMacosPlatformCandidate(manifest, latest.resulting_product_commit, latest.product_tree), /exact current platform candidate/u);
});

test('native Agent cell fails closed when its real CLI is absent, wrong, or unparseable', () => {
  const agent = buildMacosRealPlan(input).childProcesses[3];
  assert.equal(verifyMacosAgentVersion(agent, { status: 0, stdout: 'Claude Code 2.1.299\n', stderr: '' }), '2.1.299');
  const hermes = buildMacosRealPlan(input).childProcesses.find(({ cell }) => cell === 'hermes');
  assert.equal(verifyMacosAgentVersion(hermes, { status: 0, stdout: 'Hermes Agent v0.22.0 (2026.8.3)\n', stderr: '' }), '0.22.0');
  assert.throws(() => verifyMacosAgentVersion(hermes, { status: 0, stdout: 'Hermes Agent v0.20.6 (2026.8.3)\n', stderr: '' }), /native CLI version differs/u);
  assert.throws(() => verifyMacosAgentVersion(agent, { status: null, stdout: '', stderr: 'ENOENT' }), /native CLI did not run/u);
  assert.throws(() => verifyMacosAgentVersion(agent, { status: 0, stdout: 'Claude Code 2.1.274\n', stderr: '' }), /native CLI version differs/u);
  assert.throws(() => verifyMacosAgentVersion(agent, { status: 0, stdout: 'unknown\n', stderr: '' }), /native CLI version differs/u);
});

test('prepares a fresh Hermes profile through its native CLI before requiring the exact version', () => {
  const hermes = buildMacosRealPlan(input).childProcesses.find(({ cell }) => cell === 'hermes');
  assert.deepEqual(hermes.nativePreparationArguments, ['plugins', 'list', '--enabled', '--user', '--json']);
  let prepared = false;
  const result = runMacosAgentVersionProbe(hermes, (args, timeout) => {
    if (args[0] === 'plugins') {
      assert.equal(timeout, 30_000);
      prepared = true;
      return { status: 0, stdout: '[]\n', stderr: '' };
    }
    assert.deepEqual(args, ['--version']);
    assert.equal(timeout, 15_000);
    return prepared
      ? { status: 0, stdout: 'Hermes Agent v0.22.0\n', stderr: '' }
      : { status: 1, stdout: '', stderr: 'no dependency environment is committed for this install' };
  });
  assert.equal(result, 'Hermes Agent v0.22.0');
});

test('native preparation failures stop before version probing and do not admit a wrong version', () => {
  const hermes = buildMacosRealPlan(input).childProcesses.find(({ cell }) => cell === 'hermes');
  for (const failure of [
    { status: 1, stderr: 'prepare failed' },
    { status: null, error: new Error('timeout') },
  ]) {
    let calls = 0;
    assert.throws(
      () =>
        runMacosAgentVersionProbe(hermes, () => {
          calls += 1;
          return failure;
        }),
      /native profile preparation failed/u,
    );
    assert.equal(calls, 1);
  }
  assert.throws(
    () => runMacosAgentVersionProbe(hermes, (args) => ({ status: 0, stdout: args[0] === 'plugins' ? '[]' : 'Hermes Agent v0.20.6' })),
    /native CLI version differs/u,
  );
  const claude = buildMacosRealPlan(input).childProcesses[3];
  assert.equal(claude.nativePreparationArguments, undefined);
  assert.equal(
    runMacosAgentVersionProbe(claude, (args) => {
      assert.deepEqual(args, ['--version']);
      return { status: 0, stdout: 'Claude Code 2.1.299' };
    }),
    'Claude Code 2.1.299',
  );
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
  assert.throws(() => buildMacosRealPlan({ ...input, blueprintCommit: 'e559a954' }), /exact 40-character Git SHA/u);
  assert.throws(() => buildMacosRealPlan({ ...input, architecture: 'riscv64' }), /macOS architecture/u);
  assert.throws(() => buildMacosRealPlan({ ...input, repositoryRoot: 'relative/repository' }), /absolute macOS path/u);
  assert.throws(() => buildMacosRealPlan({ ...input, verifiedHeadersArchive: 'relative/headers.tar.gz' }), /absolute macOS path/u);
  assert.throws(() => buildMacosRealPlan({ ...input, playwrightBrowsersPath: 'relative/browsers' }), /absolute macOS path/u);
  assert.throws(() => buildMacosRealPlan({ ...input, tempRoot: input.temporaryParent }), /dedicated leaf/u);
  assert.throws(() => buildMacosRealPlan({ ...input, nativeAgentRoot: '/Users/owner/.local/bin' }), /dedicated leaf/u);
  assert.throws(() => buildMacosRealPlan({ ...input, nativeAgentRoot: input.tempRoot }), /different from the temporary root/u);
  assert.throws(() => buildMacosRealPlan({ ...input, launchdLabel: 'com.sapilume.core' }), /test namespace/u);
});

test('binds prepared OpenCode native dependencies to the plan and rejects an absent lock digest', () => {
  const plan = buildMacosRealPlan(input);
  assert.deepEqual(plan.openCodeDependencies, {
    root: macosPath.join(input.nativeAgentRoot, 'opencode', 'native-plugin-dependencies'),
    lockSha256: input.openCodeDependenciesLockSha256,
  });
  assert.notEqual(buildMacosRealPlan({ ...input, openCodeDependenciesLockSha256: 'f'.repeat(64) }).planDigest, plan.planDigest);
  for (const digest of [undefined, '', 'not-a-hash']) {
    assert.throws(() => buildMacosRealPlan({ ...input, openCodeDependenciesLockSha256: digest }), /OpenCode dependency lock/);
  }
});
