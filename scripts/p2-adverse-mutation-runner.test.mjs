import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { mutations as p5DecisionSupport } from './p2-adverse-mutations/p5-decision-support.mjs';
import { mutations as p5DecisionDelivery } from './p2-adverse-mutations/p5-decision-delivery.mjs';
import { mutations as p5JudgmentEvidence } from './p2-adverse-mutations/p5-judgment-evidence.mjs';

test('covers all 18 P5 production mutation identities without duplicate single-case identities', () => {
  const counts = new Map();
  for (const mutation of [...p5DecisionSupport, ...p5DecisionDelivery, ...p5JudgmentEvidence]) {
    const identity = /^P5 (M\d{2})\b/u.exec(mutation.name)?.[1];
    assert.ok(identity, `missing P5 mutation identity: ${mutation.name}`);
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
    assert.match(mutation.target, /^(apps\/core\/src\/|db\/global-migrations\/)/u);
    assert.ok(mutation.testNamePattern, `${mutation.name}: exact behavioral test is required`);
    assert.equal(mutation.compiled, true, `${mutation.name}: rebuild production dist in isolation`);
  }
  assert.deepEqual(
    [...counts.keys()].sort(),
    Array.from({ length: 18 }, (_, index) => `M${String(index + 1).padStart(2, '0')}`),
  );
  assert.deepEqual(
    [...counts].filter(([identity, count]) => identity !== 'M18' && count !== 1),
    [],
  );
  assert.equal(counts.get('M18'), 8);
});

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

test('collects both surviving mutations before failing and preserves the product source', () => {
  const target = 'apps/core/src/adapters/sqlite/context-repository.ts';
  const original = readFileSync(new URL(`../${target}`, import.meta.url), 'utf8');
  const search = "if (deletionGeneration !== prepared.retrievalTrace.deletionGeneration) return 'INDEX_STALE';";
  const mutations = ['first survivor', 'second survivor'].map((name) => ({
    name,
    target,
    search,
    replacement: search,
    suite: 'src/modules/context/global-context.test.ts',
    testNamePattern: 'binds the eligibility snapshot global deletion watermark through commit',
  }));
  const runner = new URL('./p2-adverse-mutation-runner.mjs', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { runP2SourceAdverseMutationGate } from ${JSON.stringify(runner)}; runP2SourceAdverseMutationGate(${JSON.stringify(mutations)});`,
    ],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  const receipts = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    receipts.map(({ mutation, outcome, targetRestored }) => ({ mutation, outcome, targetRestored })),
    mutations.map(({ name }) => ({ mutation: name, outcome: 'FAILED', targetRestored: true })),
  );
  assert.match(result.stderr, /P2 mutation execution failed \(2 of 2\)/u);
  assert.match(result.stderr, /first survivor/u);
  assert.match(result.stderr, /second survivor/u);
  assert.equal(readFileSync(new URL(`../${target}`, import.meta.url), 'utf8'), original);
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
