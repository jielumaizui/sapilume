import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createPlatformReliabilityCheckContext } from './p2-platform-reliability/check-context.mjs';
import { checkPlatformDenominatorContract } from './p2-platform-reliability/denominator-contract.mjs';
import { inspectBlueprintRoot, parseStandingArguments, requireBlueprintRootArgument } from './p2-standing-blueprint-root.mjs';

const entry = resolve(import.meta.dirname, 'check-p2-standing-consistency.mjs');
const rootModuleUrl = pathToFileURL(resolve(import.meta.dirname, 'p2-standing-blueprint-root.mjs')).href;

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function withBlueprintFixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-standing-root-'));
  try {
    writeFileSync(join(root, 'manifest.json'), '{"status":{"current_slice":"TEST"}}\n');
    git(root, ['init', '--quiet']);
    git(root, ['add', 'manifest.json']);
    git(root, ['-c', 'user.name=Sapilume Test', '-c', 'user.email=sapilume@example.invalid', 'commit', '--quiet', '-m', 'fixture']);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 100 });
  }
}

test('requires one explicit absolute blueprint root and no implicit environment or checkout fallback', () => {
  assert.throws(() => requireBlueprintRootArgument([]), /P2_STANDING_BLUEPRINT_ROOT_REQUIRED/u);
  assert.throws(() => requireBlueprintRootArgument(['--blueprint-root', 'relative']), /P2_STANDING_BLUEPRINT_ROOT_REQUIRED/u);
  assert.throws(() => parseStandingArguments(['--run-tests', '--run-tests', '--blueprint-root', resolve('x')]), /duplicate --run-tests/u);
  const root = resolve('explicit-blueprint');
  assert.throws(() => parseStandingArguments(['--run-tests', '--', '--blueprint-root', root]), /P2_STANDING_BLUEPRINT_ROOT_REQUIRED/u);
  assert.deepEqual(parseStandingArguments(['--run-tests', '--blueprint-root', root]), { blueprintRoot: root, runTests: true });
});

test('produces the same verified root identity from callers at different checkout depths', () => {
  withBlueprintFixture((root) => {
    const callers = [join(root, 'checkout-a'), join(root, 'nested', 'checkout-b')];
    callers.forEach((caller) => {
      mkdirSync(caller, { recursive: true });
    });
    const source = [
      `import { inspectBlueprintRoot } from ${JSON.stringify(rootModuleUrl)};`,
      `process.stdout.write(JSON.stringify(inspectBlueprintRoot(${JSON.stringify(root)})));`,
    ].join('\n');
    const outputs = callers.map((cwd) => spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd, encoding: 'utf8', windowsHide: true }));
    outputs.forEach((result) => {
      assert.equal(result.status, 0, result.stderr);
    });
    assert.equal(outputs[0].stdout, outputs[1].stdout);
    const receipt = JSON.parse(outputs[0].stdout);
    assert.equal(receipt.schema, 'P2_STANDING_BLUEPRINT_ROOT_RECEIPT_V1');
    assert.equal(receipt.canonicalPath, root);
    assert.equal(isAbsolute(receipt.canonicalPath), true);
    assert.match(receipt.gitHead, /^[a-f0-9]{40}$/u);
    assert.match(receipt.manifestSha256, /^[a-f0-9]{64}$/u);
    assert.equal(receipt.manifestBytes > 0, true);
    assert.equal(inspectBlueprintRoot(root).manifestSha256, receipt.manifestSha256);
  });
});

test('rejects a missing or wrong root before the standing test child can start', () => {
  for (const args of [['--run-tests'], ['--run-tests', '--blueprint-root', resolve('missing-blueprint-root')]]) {
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', windowsHide: true });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /P2_STANDING_BLUEPRINT_ROOT_(?:REQUIRED|INVALID)/u);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /tests [0-9]+|P2_STANDING_BLUEPRINT_ROOT_RECEIPT_V1/u);
  }
});

test('kills removal of the explicit blueprint root from the formal denominator', () => {
  const repositoryRoot = resolve(import.meta.dirname, '..');
  const fail = (message) => {
    throw new Error(message);
  };
  const baseline = createPlatformReliabilityCheckContext(repositoryRoot, fail);
  checkPlatformDenominatorContract(baseline);
  assert.throws(
    () =>
      checkPlatformDenominatorContract({
        ...baseline,
        read(path) {
          const source = baseline.read(path);
          return path === 'scripts/p2-06-local-gate.mjs'
            ? source.replace("  ['check:p2-standing', '--blueprint-root', blueprintRoot],", "  ['check:p2-standing'],")
            : source;
        },
      }),
    /H total gate omits or reorders/u,
  );
});
