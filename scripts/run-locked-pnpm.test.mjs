import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { withForeignNode } from './node-toolchain-test-helper.mjs';
import { readAgentLockInventory } from './p2-windows-agent-inventory.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const runner = join(repoRoot, 'scripts/run-locked-pnpm.mjs');

test('uses the verified archive root name as the private build-header destination', () => {
  const source = readFileSync(runner, 'utf8');
  assert.match(source, /join\(buildRoot, `node-v\$\{NODE_VERSION\}`\)/u);
});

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

test('rejects pnpm exec native builders before dispatch can clean their working directory', () => {
  for (const target of ['node-gyp', 'prebuildify']) {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-locked-exec-'));
    try {
      const buildRoot = join(root, 'build');
      const sentinel = join(buildRoot, 'must-survive');
      mkdirSync(buildRoot);
      writeFileSync(sentinel, 'preserved\n');
      writeFileSync(join(root, 'binding.gyp'), '{"targets":[]}\n');

      const result = spawnSync(process.execPath, [runner, 'exec', target, 'rebuild'], { cwd: root, encoding: 'utf8' });

      assert.notEqual(result.status, 0);
      assert.match(`${result.stderr}${result.stdout}`, /verified Node runtime and headers archives are required/u);
      assert.equal(readFileSync(sentinel, 'utf8'), 'preserved\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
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

test('confines a verified Agent lock fetch to its one isolated project and store', () => {
  const digest = readAgentLockInventory('codex').digest;
  const result = spawnSync(
    process.execPath,
    [
      runner,
      '--verified-agent-lock',
      'codex',
      digest,
      'fetch',
      'fetch',
      '--prod',
      '--frozen-lockfile',
      '--ignore-workspace',
      '--dir',
      '/tmp/escaped-project',
      '--store-dir',
      '/tmp/escaped-store',
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: '/tmp/sapilume-runner' } },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /escaped its exact phase/u);
});

test('rejects a verified Agent lock whose committed inventory digest drifted', () => {
  const result = spawnSync(
    process.execPath,
    [
      runner,
      '--verified-agent-lock',
      'codex',
      '0'.repeat(64),
      'fetch',
      'fetch',
      '--prod',
      '--frozen-lockfile',
      '--ignore-workspace',
      '--dir',
      '/tmp/sapilume-runner/sapilume-agent-cli/npm-agent-project',
      '--store-dir',
      '/tmp/sapilume-runner/sapilume-agent-cli/pnpm-store',
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: '/tmp/sapilume-runner' } },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /inventory digest drifted/u);
});
