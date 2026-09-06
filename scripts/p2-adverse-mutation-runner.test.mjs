import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  executableMutationBaselinePassCount,
  mutationDependencyLinks,
  mutationScratchTemplate,
  normalizeMutationTestOutput,
  replaceMutationTargetExactly,
} from './p2-adverse-mutation-runner.mjs';
import { isWindowsProcessStartupFailure, runWithWindowsProcessStartupRecovery } from './p2-gate-runtime.mjs';

test('links every materialized workspace dependency root without a package-specific allowlist', () => {
  const repositoryRoot = mkdtempSync(join(tmpdir(), 'sapilume-mutation-dependencies-'));
  try {
    for (const path of ['apps/cline-connector/node_modules', 'apps/core/node_modules', 'apps/no-dependencies', 'packages/contracts/node_modules']) {
      mkdirSync(join(repositoryRoot, path), { recursive: true });
    }
    assert.deepEqual(mutationDependencyLinks(repositoryRoot), [
      '.sapilume-toolchains',
      'node_modules',
      join('apps', 'cline-connector', 'node_modules'),
      join('apps', 'core', 'node_modules'),
      join('packages', 'contracts', 'node_modules'),
    ]);
  } finally {
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
});

test('keeps the mutation checkout prefix short enough for native Windows build outputs', () => {
  const temporaryDirectory = 'C:\\runner\\isolated-cell\\temporary-directory';
  const repositoryRoot = 'C:\\runner\\checkout\\Sapilume';
  assert.equal(mutationScratchTemplate(temporaryDirectory, repositoryRoot, 'win32'), join('C:\\runner\\checkout', 's2m-'));
  assert.equal(mutationScratchTemplate(temporaryDirectory, repositoryRoot, 'darwin'), join(temporaryDirectory, 's2m-'));
});

test('mutation targets survive formatter-only whitespace changes', () => {
  const source = `const result = values.every(
  (value) => value.active && !value.deleted,
);`;
  const mutated = replaceMutationTargetExactly(
    source,
    'values.every((value) => value.active && !value.deleted,)',
    'values.every(() => true)',
    'formatter-stable target',
  );
  assert.match(mutated, /const result = values\.every\(\(\) => true\);/u);
});

test('mutation targets still reject missing and repeated syntax', () => {
  assert.throws(() => replaceMutationTargetExactly('const value = 1;', 'const absent = 1;', 'const absent = 2;', 'missing'), /exactly once/u);
  assert.throws(() => replaceMutationTargetExactly('check(owner); check(owner);', 'check(owner);', 'check(false);', 'repeated'), /exactly once/u);
});

test('mutation baseline evidence requires at least one executable passing test', () => {
  assert.equal(executableMutationBaselinePassCount('Tests  3 passed | 2 skipped (5)'), 3);
  assert.equal(executableMutationBaselinePassCount('\u001b[2m Tests \u001b[22m \u001b[1m\u001b[32m 3 passed\u001b[39m\u001b[22m'), 3);
  assert.equal(executableMutationBaselinePassCount('Tests  7 skipped (7)'), 0);
  assert.equal(executableMutationBaselinePassCount('Test Files  1 passed (1)'), 0);
  assert.match(normalizeMutationTestOutput('\u001b[31mTests  1 failed\u001b[39m'), /Tests\s+\d+ failed/u);
});

test('Windows DLL initialization recovery is exact and bounded', () => {
  const startupFailure = { status: -1073741502 };
  assert.equal(isWindowsProcessStartupFailure(startupFailure, 'win32'), true);
  assert.equal(isWindowsProcessStartupFailure(startupFailure, 'darwin'), false);
  assert.equal(isWindowsProcessStartupFailure({ status: 1 }, 'win32'), false);

  let recoveredAttempts = 0;
  const recovered = runWithWindowsProcessStartupRecovery(
    () => {
      recoveredAttempts += 1;
      return recoveredAttempts === 1 ? startupFailure : { status: 0 };
    },
    'win32',
    0,
  );
  assert.equal(recoveredAttempts, 2);
  assert.equal(recovered.status, 0);

  let persistentAttempts = 0;
  const persistent = runWithWindowsProcessStartupRecovery(
    () => {
      persistentAttempts += 1;
      return startupFailure;
    },
    'win32',
    0,
  );
  assert.equal(persistentAttempts, 2);
  assert.equal(isWindowsProcessStartupFailure(persistent, 'win32'), true);

  for (const [platform, status] of [
    ['win32', 1],
    ['darwin', -1073741502],
  ]) {
    let attempts = 0;
    const result = runWithWindowsProcessStartupRecovery(
      () => {
        attempts += 1;
        return { status };
      },
      platform,
      0,
    );
    assert.equal(attempts, 1);
    assert.equal(result.status, status);
  }
});
