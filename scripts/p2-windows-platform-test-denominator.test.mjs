import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';

import { checkWindowsPlatformTestDenominator, WINDOWS_PLATFORM_TEST_CASES } from './p2-windows-platform-test-denominator.mjs';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');
const roots = [];
const requiredPaths = Object.freeze([
  ...new Set(WINDOWS_PLATFORM_TEST_CASES.flatMap((testCase) => [testCase.gatePath, testCase.sourcePath, testCase.replacement?.sourcePath]).filter(Boolean)),
]);

afterEach(() => {
  if (process.platform === 'win32') {
    const failures = [];
    for (const root of roots.splice(0).reverse()) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'script fixture cleanup failed');
    return;
  }
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-platform-test-denominator-'));
  roots.push(root);
  for (const relativePath of requiredPaths) {
    const destination = join(root, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(REPOSITORY_ROOT, relativePath), destination);
  }
  return root;
}

function mutate(root, relativePath, before, after) {
  const path = join(root, relativePath);
  const source = readFileSync(path, 'utf8');
  assert.equal(source.split(before).length - 1, 1, `fixture mutation target drifted: ${relativePath}`);
  writeFileSync(path, source.replace(before, after), 'utf8');
}

function fail(message) {
  throw new Error(message);
}

function expectFailure(root, scope, pattern) {
  assert.throws(() => checkWindowsPlatformTestDenominator(root, scope, fail), pattern);
}

test('accepts the complete Windows platform-test denominator', () => {
  const root = fixtureRoot();
  assert.deepEqual(checkWindowsPlatformTestDenominator(root, 'PACKAGE', fail).cases, [
    {
      id: 'PACKAGE_CANDIDATE_PERMISSION_ENVELOPE',
      disposition: 'EXECUTED',
      test: {
        sourcePath: 'apps/core/src/composition/package-candidate-permission-adverse.test.ts',
        title: 'actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs',
        assertionCount: 7,
      },
      windowsReplacement: null,
    },
    {
      id: 'PREVIOUS_BUILD_OPAQUE_V3_ROLLBACK',
      disposition: 'EXECUTED',
      test: {
        sourcePath: 'apps/core/src/composition/e-build-v3-rollback.integration.test.ts',
        title: 'runs a real previous-build process against an opaque v3 store and acknowledges only the stable projection',
        assertionCount: 8,
      },
      windowsReplacement: null,
    },
  ]);
  assert.deepEqual(checkWindowsPlatformTestDenominator(root, 'SHARED_PREFLIGHT', fail).cases, [
    {
      id: 'POSIX_EXTERNALLY_WRITABLE_PUBLICATION_DIRECTORY',
      disposition: 'NOT_APPLICABLE',
      test: {
        sourcePath: 'apps/core/src/composition/fs-target-discipline.test.ts',
        title: 'refuses an externally writable publication directory before it can reserve a target leaf',
        assertionCount: 1,
      },
      windowsReplacement: {
        sourcePath: 'packages/agent-connector-bridge/src/safe-files.test.ts',
        title: 'seals and then exactly re-verifies one directory and file through the native owner',
        assertionCount: 6,
      },
    },
  ]);
});

test('rejects either formal gate bypassing the shared Windows platform-test denominator', () => {
  const packageRoot = fixtureRoot();
  mutate(packageRoot, 'scripts/p2-package-gate.mjs', "    const denominator = checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'PACKAGE', fail);\n", '');
  expectFailure(packageRoot, 'PACKAGE', /PACKAGE gate bypasses/u);

  const preflightRoot = fixtureRoot();
  mutate(
    preflightRoot,
    'scripts/p2-windows-shared-preflight.mjs',
    "const denominator = checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'SHARED_PREFLIGHT', fail);\n",
    '',
  );
  expectFailure(preflightRoot, 'SHARED_PREFLIGHT', /SHARED_PREFLIGHT gate bypasses/u);
});

test('rejects a Windows skip or a missing assertion denominator for a required package test', () => {
  const permissionPath = 'apps/core/src/composition/package-candidate-permission-adverse.test.ts';
  const root = fixtureRoot();
  mutate(
    root,
    permissionPath,
    "  it('actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs', async () => {\n",
    "  it.skipIf(process.platform === 'win32')(" +
      "'actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs', async () => {\n",
  );
  expectFailure(root, 'PACKAGE', /PACKAGE_CANDIDATE_PERMISSION_ENVELOPE/u);

  const assertionRoot = fixtureRoot();
  mutate(assertionRoot, permissionPath, '    expect.assertions(7);\n', '');
  expectFailure(assertionRoot, 'PACKAGE', /PACKAGE_CANDIDATE_PERMISSION_ENVELOPE/u);
});

test('rejects a zero-assertion Windows return or missing assertion denominator for previous-build rollback', () => {
  const rollbackPath = 'apps/core/src/composition/e-build-v3-rollback.integration.test.ts';
  const root = fixtureRoot();
  mutate(root, rollbackPath, '    expect.assertions(8);\n', "    expect.assertions(8);\n    if (process.platform === 'win32') return;\n");
  expectFailure(root, 'PACKAGE', /zero-assertion Windows return/u);

  const assertionRoot = fixtureRoot();
  mutate(assertionRoot, rollbackPath, '    expect.assertions(8);\n', '');
  expectFailure(assertionRoot, 'PACKAGE', /PREVIOUS_BUILD_OPAQUE_V3_ROLLBACK/u);
});

test('rejects a missing NOT_APPLICABLE declaration or Windows DACL replacement', () => {
  const root = fixtureRoot();
  mutate(
    root,
    'apps/core/src/composition/fs-target-discipline.test.ts',
    "  it.skipIf(process.platform === 'win32')('refuses an externally writable publication directory before it can reserve a target leaf', () => {\n",
    "  it('refuses an externally writable publication directory before it can reserve a target leaf', () => {\n",
  );
  expectFailure(root, 'SHARED_PREFLIGHT', /not explicitly marked NOT_APPLICABLE/u);

  const filterRoot = fixtureRoot();
  mutate(filterRoot, 'scripts/p2-windows-shared-preflight.mjs', "  'src/safe-files.test.ts',\n", '');
  expectFailure(filterRoot, 'SHARED_PREFLIGHT', /omits its Windows DACL replacement/u);

  const assertionRoot = fixtureRoot();
  mutate(assertionRoot, 'packages/agent-connector-bridge/src/safe-files.test.ts', '    expect.assertions(6);\n', '');
  expectFailure(assertionRoot, 'SHARED_PREFLIGHT', /DACL replacement can pass without/u);
});
