import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { withForeignNode } from './node-toolchain-test-helper.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const runner = join(repoRoot, 'scripts/run-locked-pnpm.mjs');

test('refuses a foreign Node executable before it can invoke pnpm or node-gyp', () => {
  const result = withForeignNode((foreignNode) => spawnSync(foreignNode, [runner, '--version'], { cwd: repoRoot, encoding: 'utf8' }));

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /must be executed by the published Node runtime/u);
});

test('rejects a native build before pnpm can clean an existing addon when no verified Node artifacts were supplied', () => {
  const result = spawnSync(process.execPath, [runner, '--filter', '@sapilume/agent-connector-bridge', 'run', 'build'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /verified Node runtime and headers archives are required/u);
  assert.doesNotMatch(`${result.stderr}${result.stdout}`, /gyp http /u);
});

test('treats package-script dispatch as native-build capable until both verified artifacts are supplied', () => {
  const result = spawnSync(process.execPath, [runner, '--filter', '@sapilume/core', 'run', 'typecheck'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /verified Node runtime and headers archives are required/u);
  assert.doesNotMatch(`${result.stderr}${result.stdout}`, /gyp http /u);
});

test('rejects either verified Node artifact without its paired owner', () => {
  for (const args of [
    ['--node-archive', '/missing-runtime', '--version'],
    ['--node-headers-archive', '/missing-headers', '--version'],
  ]) {
    const result = spawnSync(process.execPath, [runner, ...args], { cwd: repoRoot, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}${result.stdout}`, /runtime and headers archives must be supplied together/u);
  }
});

test('forces every locked pnpm child to build native addons from the verified source headers', () => {
  const result = spawnSync(process.execPath, [runner, 'exec', 'node', '-p', 'process.env.npm_config_build_from_source'], { cwd: repoRoot, encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'true');
});

test('prevents node-gyp Python imports from mutating the published pnpm inventory', () => {
  const result = spawnSync(process.execPath, [runner, 'exec', 'node', '-p', 'process.env.PYTHONDONTWRITEBYTECODE'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '1');
});

test('does not let the Windows fetch exception weaken or add behavior to the frozen install', () => {
  for (const extra of ['--no-frozen-lockfile', '--force', '--lockfile-only']) {
    const result = spawnSync(process.execPath, [runner, '--allow-frozen-lockfile-fetch', '--', 'install', '--frozen-lockfile', extra], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}${result.stdout}`, /exact frozen-lockfile install/u);
  }
});

test('confines a verified Agent package install to the isolated runner prefix', () => {
  const result = spawnSync(
    process.execPath,
    [
      runner,
      '--verified-agent-package',
      '/tmp/escaped-agent.tgz',
      '1',
      `sha512-${Buffer.alloc(64).toString('base64')}`,
      '@escaped/agent',
      '--',
      'add',
      '--global',
      '--global-dir',
      '/tmp/escaped-global',
      '--global-bin-dir',
      '/tmp/escaped-bin',
      '--allow-build=@escaped/agent',
      '/tmp/escaped-agent.tgz',
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: '/tmp/sapilume-runner' } },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /only for one exact global archive install/u);
});

test('rejects a verified Agent install that skips the pinned build-script approval', () => {
  const prefix = '/tmp/sapilume-runner/sapilume-agent-cli';
  const result = spawnSync(
    process.execPath,
    [
      runner,
      '--verified-agent-package',
      `${prefix}/agent.tgz`,
      '1',
      `sha512-${Buffer.alloc(64).toString('base64')}`,
      'agent',
      '--',
      'add',
      '--global',
      '--global-dir',
      `${prefix}/global`,
      '--global-bin-dir',
      prefix,
      `${prefix}/agent.tgz`,
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: '/tmp/sapilume-runner' } },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /only for one exact global archive install/u);
});

test('rejects a verified Agent install whose build-script approval names another package', () => {
  const prefix = '/tmp/sapilume-runner/sapilume-agent-cli';
  const result = spawnSync(
    process.execPath,
    [
      runner,
      '--verified-agent-package',
      `${prefix}/agent.tgz`,
      '1',
      `sha512-${Buffer.alloc(64).toString('base64')}`,
      'agent',
      '--',
      'add',
      '--global',
      '--global-dir',
      `${prefix}/global`,
      '--global-bin-dir',
      prefix,
      '--allow-build=other',
      `${prefix}/agent.tgz`,
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: '/tmp/sapilume-runner' } },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /only for one exact global archive install/u);
});
