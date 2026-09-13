import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import test from 'node:test';
import {
  executableMutationBaselinePassCount,
  mutationDependencyLinks,
  mutationScratchTemplate,
  normalizeMutationTestOutput,
  replaceMutationTargetExactly,
} from './p2-adverse-mutation-runner.mjs';
import { isWindowsProcessStartupFailure } from './p2-gate-runtime.mjs';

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
  assert.equal(mutationScratchTemplate(temporaryDirectory, repositoryRoot, 'win32'), win32.join('C:\\runner\\checkout', 's2m-'));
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

test('recognizes Windows DLL initialization failure without treating ordinary test failures as startup failures', () => {
  for (const status of [-1073741502, 0xc0000142]) {
    assert.equal(isWindowsProcessStartupFailure({ status }, 'win32'), true);
    assert.equal(isWindowsProcessStartupFailure({ status, error: new Error('launcher failure') }, 'win32'), true);
    assert.equal(isWindowsProcessStartupFailure({ status }, 'darwin'), false);
  }
  for (const status of [0, 1, 124, null, undefined]) {
    assert.equal(isWindowsProcessStartupFailure({ status }, 'win32'), false);
  }
});
