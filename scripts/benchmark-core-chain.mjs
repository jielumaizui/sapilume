import assert from 'node:assert/strict';
import { createBenchmarkProcessOwner, persistBenchmarkFailure, reportBenchmarkError } from './core-chain-process-lifecycle.mjs';
import {
  NATIVE_BINDING_HARNESS_PATHS,
  assertHarnessCoverage,
  inspectSqliteFiles,
  validateNativeShape,
  validateNativeReceipt,
  validateAfterGateIdentity,
  hashFileSha256,
} from './core-chain-native-identity.mjs';

export const AGENTS = ['claude-code', 'codex', 'openclaw', 'hermes', 'opencode', 'cline'];
const cells = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(2, '0')}`);
export const RETRIEVAL_CELLS = cells('R', 6);
export const SOURCE_CELLS = cells('S', 14);
export const WRITE_CELLS = [...cells('L', 6), 'W01', 'W02', 'T01'];
export const TIMING_CELLS = [...cells('L', 6), ...RETRIEVAL_CELLS, ...SOURCE_CELLS, 'W01', 'W02', 'T01', 'T02'];
export const FUNCTIONAL_CELLS = [
  ...AGENTS.flatMap((sender) => AGENTS.flatMap((receiver) => ['AUTO', 'REMEMBER'].map((mode) => `C01-${sender}-${receiver}-${mode}`))),
  ...AGENTS.flatMap((agent) => ['CAPTURE_ONLY', 'CONTEXT_ONLY', 'BOTH', 'NEITHER'].map((mode) => `C02-${agent}-${mode}`)),
  'C03-LIVE',
  'C03-HISTORY_LIVE',
];

// Existing invariant/mutation test owners must follow the same production refactor.
const RELATED_TEST_SUPPORT = new Set([
  'scripts/p1-global-source-invariant-model-rules.mjs',
  'scripts/p1-global-source-context-invariant-cases.mjs',
  'scripts/p2-adverse-mutations/context-evidence.mjs',
  'scripts/critical-coverage-owners.v1.json',
  'apps/core/src/modules/context/worker/__snapshots__/context-worker-selection-boundaries.json',
]);
// Only this change's four common measurement paths extend the prior rule.
export function unchangedProductionPath(file) {
  return (
    [
      'apps/core/performance/core-chain-metrics.ts',
      'scripts/benchmark-core-chain.mjs',
      'scripts/benchmark-core-chain.test.mjs',
      'apps/core/performance/core-chain-performance-fixture.ts',
      'scripts/core-chain-native-identity.mjs',
      'scripts/core-chain-native-identity.d.mts',
      'scripts/core-chain-native-identity.test.mjs',
      'scripts/core-chain-process-lifecycle.mjs',
      'scripts/core-chain-process-lifecycle.test.mjs',
    ].includes(file) ||
    file.endsWith('.test.ts') ||
    file.startsWith('docs/') ||
    RELATED_TEST_SUPPORT.has(file)
  );
}
export function productionChanges(changed) {
  return changed.filter((file) => !file.endsWith('.test.ts') && !file.startsWith('docs/') && !RELATED_TEST_SUPPORT.has(file));
}

export function segmentPlan(scope) {
  if (!['baseline', 'p01', 'p02', 'final'].includes(scope)) throw new Error('Unknown core-chain scope');
  const plan = [];
  const add = (cell, arm, block, segment, warmups, samples) => plan.push({ cell, arm, block, segment, warmups, samples });
  if (scope === 'baseline') {
    for (const cell of TIMING_CELLS) add(cell, 'A', 0, 'PREFLIGHT', 0, 1);
    for (const cell of FUNCTIONAL_CELLS) add(cell, 'A', 0, 'FUNCTIONAL', 0, 1);
  }
  const comparisonCells = scope === 'baseline' ? ['R02', 'S07'] : scope === 'p01' ? SOURCE_CELLS : scope === 'p02' ? RETRIEVAL_CELLS : TIMING_CELLS;
  for (const cell of comparisonCells) {
    if (cell === 'T02') {
      for (const arm of ['A', 'B']) add(cell, arm, 0, 'BOUNDARY', 0, 3);
      continue;
    }
    for (let block = 0; block < (scope === 'baseline' ? 1 : 3); block++) {
      for (const segment of ['A1', 'B1', 'B2', 'A2'])
        add(cell, segment[0], block, segment, WRITE_CELLS.includes(cell) ? 1 : 3, WRITE_CELLS.includes(cell) ? 6 : 30);
    }
  }
  if (scope === 'final') {
    for (let block = 0; block < 10; block++) for (const arm of block % 2 === 0 ? ['A', 'B'] : ['B', 'A']) add('L01', arm, block, 'COLD', 0, 1);
    for (const cell of FUNCTIONAL_CELLS) for (const arm of ['A', 'B']) add(cell, arm, 0, 'FUNCTIONAL', 0, 1);
  }
  return plan;
}

export function testFile(cell) {
  if (RETRIEVAL_CELLS.includes(cell)) return 'performance/core-chain-retrieval.test.ts';
  if (SOURCE_CELLS.includes(cell)) return 'performance/p2-source-span-read.test.ts';
  if (WRITE_CELLS.includes(cell) || cell === 'T02' || FUNCTIONAL_CELLS.includes(cell)) return 'performance/core-chain-latency.test.ts';
  throw new Error('Unknown core-chain cell');
}

export function nearestRank(values, quantile) {
  if (values.length === 0 || !(quantile > 0 && quantile <= 1) || values.some((value) => !Number.isFinite(value) || value < 0))
    throw new Error('Invalid quantile input');
  return [...values].sort((a, b) => a - b)[Math.ceil(quantile * values.length) - 1];
}

export function distribution(values) {
  return { count: values.length, p50: nearestRank(values, 0.5), p95: nearestRank(values, 0.95), p99: nearestRank(values, 0.99), max: nearestRank(values, 1) };
}

// Numerical Recipes LCG: a frozen reproducible resampling stream, not product randomness.
function random(seed) {
  let state = seed >>> 0;
  return (size) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * size);
  };
}

/** Blocks contain ordinal-aligned [A1, B1, A2, B2] quartets. */
export function pairedBootstrap(blocks) {
  if (![1, 3].includes(blocks.length) || blocks.some((block) => block.length === 0 || block.length !== blocks[0].length))
    throw new Error('Invalid ABBA blocks');
  if (blocks.some((block) => block.some((quartet) => quartet.length !== 4 || quartet.some((value) => !Number.isFinite(value) || value < 0))))
    throw new Error('Invalid ABBA observation');
  const base = blocks.flatMap((block) => block.flatMap((q) => [q[0], q[2]]));
  const candidate = blocks.flatMap((block) => block.flatMap((q) => [q[1], q[3]]));
  const pick = random(20261016);
  const ratios = [],
    differences = [];
  for (let repetition = 0; repetition < 10000; repetition++) {
    const a = [],
      b = [];
    for (let chosen = 0; chosen < blocks.length; chosen++) {
      const block = blocks[pick(blocks.length)];
      for (let ordinal = 0; ordinal < block.length; ordinal++) {
        const quartet = block[pick(block.length)];
        a.push(quartet[0], quartet[2]);
        b.push(quartet[1], quartet[3]);
      }
    }
    const a95 = nearestRank(a, 0.95),
      b95 = nearestRank(b, 0.95);
    if (a95 === 0) throw new Error('Zero baseline p95 invalidates measurement');
    ratios.push(b95 / a95);
    differences.push(b95 - a95);
  }
  // Differences may be negative; percentile index is still the specified nearest rank.
  const interval = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return [sorted[249], sorted[9749]];
  };
  return {
    base: distribution(base),
    candidate: distribution(candidate),
    ratio95: interval(ratios),
    difference95: interval(differences),
    bootstrap: { seed: 20261016, repetitions: 10000, blocks: blocks.length, ordinals: blocks[0].length },
  };
}

export function nonRegression(result) {
  const [low, high] = result.difference95;
  const epsilon = Math.max(1, result.base.p95 * 0.01);
  if (low > 0) return 'REGRESSION';
  if (high <= 0) return 'NO_REGRESSION';
  return high <= epsilon ? 'WITHIN_RESOLUTION' : 'INCONCLUSIVE';
}

const ORIGINAL_BASE = '4e0318600f3cfcde48eccb9090d215df6a329ec0';
// Immutable test-only baseline whose production tree was restored to ORIGINAL_BASE.
const ORIGINAL_HARNESS = '70dcff98cc76c9d585df6fb719d7a36bfaa8b11a';
// User-adopted native build; the original R03 selector/resource defect is unchanged.
export const ACCEPTED_SQLITE_BASE = '50144eaeb7dd7dae98df3cba716a33eeb2d3e07b';
// Only records validated against the frozen checkout and actual process/test receipts can enter statistics.
const knownResourceFailures = new WeakSet();
export function validateSegment(record, part, identity, processReceipt, testReceipt, processLog = '') {
  assert.deepEqual(record.identity, identity, 'Loaded segment identity missing or changed');
  for (const key of ['cell', 'block', 'segment']) assert.equal(record[key], part[key]);
  assert.equal(record.requestedSamples, part.samples);
  assert.equal(record.samples.length, part.samples);
  record.samples.forEach((sample, ordinal) => {
    assert.equal(sample.ordinal, ordinal);
    assert.ok(sample.oracle && typeof sample.oracle === 'object', 'Missing business oracle');
  });
  assert.equal(processReceipt.cleanupStatus, 'PASS');
  assert.equal(processReceipt.activeAfterCleanup, 0);
  assert.equal(processReceipt.timedOut, false);
  assert.equal(processReceipt.error, null);
  if (record.status === 'COMPLETE') {
    assert.equal(processReceipt.exitCode, 0);
    assert.equal(testReceipt.success, true);
    return false;
  }
  assert.equal(part.arm, 'A');
  assert.equal(part.cell, 'R03');
  assert.ok(identity.originalProductionBase === ORIGINAL_BASE || identity.acceptedSqliteBase === ACCEPTED_SQLITE_BASE);
  assert.equal(record.status, 'FAILED');
  assert.equal(record.failureKind, 'CHILD_RSS_LIMIT');
  assert.ok(record.resources.observed_peak_child_rss > 268435456);
  assert.ok(record.resources.rssSamples > 0);
  assert.equal(record.resources.pollingIntervalMs, 25);
  assert.equal(processReceipt.exitCode, 1);
  assert.equal(testReceipt.success, false);
  assert.equal(testReceipt.numFailedTests, 1);
  assert.equal(testReceipt.numTotalTests, 1);
  assert.equal(testReceipt.testResults.length, 1);
  const suite = testReceipt.testResults[0];
  assert.equal(suite.message, '');
  assert.equal(suite.assertionResults.length, 1);
  const assertion = suite.assertionResults[0];
  assert.equal(assertion.title, 'R03');
  assert.equal(assertion.status, 'failed');
  assert.equal(assertion.failureMessages.length, 1);
  assert.ok(assertion.failureMessages[0].startsWith(`ChildRssLimitError: ${record.failure}\n`));
  assert.doesNotMatch(processLog, /Unhandled Errors|Unhandled Rejection|Uncaught Exception/);
  // The test's finally awaits fixture.close(); a cleanup exception replaces the RSS error above.
  knownResourceFailures.add(record);
  return true;
}

export function compareSegments(records, metric) {
  const blockNumbers = [...new Set(records.map((record) => record.block))].sort((a, b) => a - b);
  const blocks = blockNumbers.map((block) => {
    const four = ['A1', 'B1', 'A2', 'B2'].map((segment) => {
      const found = records.filter((record) => record.block === block && record.segment === segment);
      assert.equal(found.length, 1, `Missing/duplicate ${block}/${segment}`);
      assert.ok(found[0].status === 'COMPLETE' || knownResourceFailures.has(found[0]), 'Unvalidated failed segment');
      assert.equal(found[0].samples.length, found[0].requestedSamples);
      return found[0].samples;
    });
    assert.ok(
      four.every((samples) => samples.length === four[0].length),
      'ABBA denominator mismatch',
    );
    return four[0].map((_, ordinal) => {
      const observations = four.map((samples) => samples[ordinal]);
      for (const sample of observations) {
        assert.equal(sample.ordinal, ordinal);
        assert.ok(sample.oracle && typeof sample.oracle === 'object', 'Missing business oracle');
      }
      assert.deepEqual(observations[1].oracle, observations[0].oracle, 'Pair 1 business equivalence failed');
      assert.deepEqual(observations[3].oracle, observations[2].oracle, 'Pair 2 business equivalence failed');
      return observations.map((sample) => sample[metric]);
    });
  });
  return pairedBootstrap(blocks);
}

// User's later stable-faster rule, implemented by the executed v55 qualification.
// Statistics and nonRegression remain the original functions; no new resampling.
export function stableGainFromComparisons(rounds, pooled) {
  assert.equal(rounds.length, 3, 'exactly three original rounds required');
  assert.deepEqual(rounds.map((row) => row.block).sort(), [0, 1, 2]);
  return (
    rounds.every(
      (row) => ['NO_REGRESSION', 'WITHIN_RESOLUTION'].includes(nonRegression(row)) && row.candidate.p50 < row.base.p50 && row.candidate.p95 < row.base.p95,
    ) &&
    ['NO_REGRESSION', 'WITHIN_RESOLUTION'].includes(nonRegression(pooled)) &&
    pooled.difference95[1] < 0
  );
}

// Exact reviewed diff, not a broad exemption for native/adapter changes.
export function validateFinalIdentityManifest(manifest, actual) {
  assert.equal(manifest.schema, 'sapilume.core-chain-final-identity.v1');
  assert.equal(manifest.status, 'REVIEWED_READY');
  assert.deepEqual(manifest.platform, actual.platform);
  assert.equal(manifest.gainRule, 'THREE_ROUND_P50_P95_FASTER_AND_POOLED_NEGATIVE_DIFFERENCE_CI');
  assert.equal(manifest.commonHarnessSha256, actual.A.harnessHash);
  assert.equal(actual.A.harnessHash, actual.B.harnessHash);
  assert.equal(actual.A.nodeHash, actual.B.nodeHash);
  for (const arm of ['A', 'B']) {
    assert.equal(manifest.arms[arm].root, actual[arm].root);
    assert.equal(manifest.arms[arm].node, actual[arm].node);
    validateNativeShape(manifest.arms[arm].native);
    assert.deepEqual(manifest.arms[arm].native, actual[arm].native, arm + ' exact native files');
    assert.equal(manifest.arms[arm].artifactHash, actual[arm].artifactHash);
    for (const field of ['commit', 'tree', 'lockHash', 'nodeHash', 'artifactHash']) {
      assert.match(manifest.arms[arm][field], /^[a-f0-9]{40}$|^[a-f0-9]{64}$/);
      assert.equal(actual[arm][field], manifest.arms[arm][field], arm + ' ' + field);
    }
    assert.deepEqual(actual.changedFiles[arm], manifest.changedFiles[arm], arm + ' exact changed bytes');
  }
  assert.deepEqual([...actual.changed].sort(), Object.keys(manifest.changedFiles.A).sort());
  assert.deepEqual(Object.keys(manifest.changedFiles.A).sort(), Object.keys(manifest.changedFiles.B).sort());
  assert.equal(
    actual.lockWithoutSqlitePatchHash.A,
    actual.lockWithoutSqlitePatchHash.B,
    'Only the three exact better-sqlite3 patch hash occurrences may differ',
  );
  assert.deepEqual(manifest.productionChanged, actual.productionChanged);
  assert.deepEqual(manifest.retained, actual.retained);
}

export function parseArguments(args) {
  const names = [
    'base-root',
    'candidate-root',
    'output-root',
    'scope',
    'node-archive',
    'node-headers-archive',
    'node-import-library',
    'blueprint-root',
    'identity-manifest',
    'identity-manifest-sha256',
  ];
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.slice(2),
      value = args[i + 1];
    if (!args[i]?.startsWith('--') || !names.includes(key) || !value || value.startsWith('--') || Object.hasOwn(options, key))
      throw new Error('Invalid or duplicate benchmark argument');
    options[key] = value;
  }
  for (const name of names.slice(0, 6)) if (!options[name]) throw new Error(`Missing --${name}`);
  segmentPlan(options.scope);
  if (options.scope === 'final') {
    assert(options['identity-manifest'], 'final requires an external reviewed identity manifest');
    assert.match(options['identity-manifest-sha256'] ?? '', /^[a-f0-9]{64}$/);
  } else {
    assert(!options['identity-manifest'] && !options['identity-manifest-sha256']);
  }
  return options;
}

export const HARNESS_PATHS = [
  ...NATIVE_BINDING_HARNESS_PATHS,
  'apps/core/performance/core-chain-arrival-phase.ts',
  'apps/core/performance/core-chain-content-reads.ts',
  'apps/core/performance/core-chain-latency.test.ts',
  'apps/core/performance/core-chain-retrieval.test.ts',
  'apps/core/performance/p2-source-span-read.test.ts',
  'apps/core/performance/core-chain-performance-fixture.ts',
  'apps/core/performance/core-chain-metrics.ts',
  'apps/core/performance/process-memory.ts',
  'apps/core/src/modules/context/worker/__snapshots__/context-worker-selection.test.ts.snap',
  'apps/core/tsconfig.core-chain-performance.json',
  'apps/core/vitest.performance.config.ts',
  'apps/core/src/test-support/native-context-provider.ts',
  'apps/core/src/test-support/native-context-provider.test.ts',
  'scripts/benchmark-core-chain.mjs',
  'scripts/benchmark-core-chain.test.mjs',
  'scripts/macos-real-process.mjs',
  'scripts/core-chain-process-lifecycle.mjs',
  'scripts/core-chain-process-lifecycle.test.mjs',
  'scripts/p2-windows-gate-process-owner.ps1',
  'scripts/p2-windows-job-process-owner.cs',
  'scripts/run-locked-pnpm.mjs',
  'scripts/build-with-receipt.mjs',
];

export async function runBenchmark(options) {
  const fs = await import('node:fs'),
    path = await import('node:path'),
    crypto = await import('node:crypto'),
    os = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const { runtimeNodeRelativePath, toolchainDirectoryName } = await import('./node-toolchain-contract.mjs');
  const { repositoryInputsDigest, canReuseReceipt } = await import('./build-with-receipt.mjs');
  const { runMacosNativeCommand } = await import('./macos-real-process.mjs');
  const exact = (value) => {
    if (!path.isAbsolute(value) || fs.realpathSync(value) !== value) throw new Error(`Expected absolute realpath: ${value}`);
    return value;
  };
  const rootA = exact(options['base-root']),
    rootB = exact(options['candidate-root']);
  if (options.scope === 'baseline' ? rootA !== rootB : rootA === rootB) throw new Error('Benchmark roots violate scope isolation');
  const archives = ['node-archive', 'node-headers-archive', ...(process.platform === 'win32' ? ['node-import-library'] : [])];
  for (const argument of archives) exact(options[argument]);
  const requested = options['output-root'];
  if (!path.isAbsolute(requested) || !/^[-a-zA-Z0-9_.]+$/.test(path.basename(requested)) || ['.', '..'].includes(path.basename(requested)))
    throw new Error('Output needs an absolute new single directory');
  const outputRoot = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
  for (const root of [rootA, rootB])
    if (outputRoot === root || outputRoot.startsWith(root + path.sep)) throw new Error('Output must be outside both source worktrees');
  fs.mkdirSync(outputRoot);
  const save = (name, value) => fs.writeFileSync(path.join(outputRoot, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  const git = (root, ...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`Git ${args[0]} failed`);
    return result.stdout.trim();
  };
  const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const hashFiles = (root, files) => digest(files.map((file) => `${file}\0${hashFileSha256(path.join(root, file))}\0`).join(''));
  const plan = segmentPlan(options.scope);
  const completed = [];
  let metadata, owner;
  try {
    if (process.platform !== 'win32') owner = createBenchmarkProcessOwner(runMacosNativeCommand);
    const identify = (root) => {
      if (git(root, 'status', '--porcelain') !== '') throw new Error(`Benchmark requires a clean frozen tree: ${root}`);
      const node = exact(
        path.join(root, '.sapilume-toolchains', toolchainDirectoryName(process.platform, process.arch), runtimeNodeRelativePath(process.platform)),
      );
      const receipt = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/.cache/sapilume/build-receipt.json'), 'utf8'));
      if (!canReuseReceipt(receipt, repositoryInputsDigest(root), root)) throw new Error(`Build receipt does not match ${root}`);
      const version = spawnSync(node, ['--version'], { encoding: 'utf8' });
      if (version.status !== 0 || version.stdout.trim() !== 'v24.19.0') throw new Error('Own locked Node 24.19.0 required');
      const unchangedProductionSince = (reference) =>
        git(root, 'diff', '--name-only', reference, 'HEAD').split('\n').filter(Boolean).every(unchangedProductionPath);
      assertHarnessCoverage(HARNESS_PATHS);
      const native = inspectSqliteFiles(root);
      const packagedNative = receipt.outputs
        .flatMap((output) => output.files)
        .filter((file) => file.path === 'apps/core/dist/development-executable/native/better_sqlite3.node');
      assert(packagedNative.length > 0, 'build receipt must bind packaged SQLite');
      assert(
        packagedNative.every((file) => file.sha256 === native.sha256),
        'package/native build artifact mismatch',
      );
      return {
        native,
        artifactHash: digest(JSON.stringify(receipt.outputs)),
        originalProductionBase: unchangedProductionSince(ORIGINAL_HARNESS) ? ORIGINAL_BASE : null,
        acceptedSqliteBase: unchangedProductionSince(ACCEPTED_SQLITE_BASE) ? ACCEPTED_SQLITE_BASE : null,
        root,
        node,
        commit: git(root, 'rev-parse', 'HEAD'),
        tree: git(root, 'rev-parse', 'HEAD^{tree}'),
        parent: git(root, 'rev-parse', 'HEAD^'),
        harnessHash: hashFiles(root, HARNESS_PATHS),
        lockHash: hashFileSha256(path.join(root, 'pnpm-lock.yaml')),
        buildReceiptHash: digest(JSON.stringify(receipt)),
        nodeHash: hashFileSha256(node),
      };
    };
    assert.equal(process.version, 'v24.19.0', 'Orchestrator must use locked Node');
    const A = identify(rootA),
      B = rootA === rootB ? A : identify(rootB);
    for (const field of ['harnessHash', 'nodeHash']) assert.equal(A[field], B[field], `Two-arm ${field} mismatch`);
    if (options.scope !== 'final') assert.equal(A.lockHash, B.lockHash, 'Two-arm lockHash mismatch');
    assert.equal(
      digest(fs.readFileSync(new URL(import.meta.url))),
      digest(fs.readFileSync(path.join(rootA, 'scripts/benchmark-core-chain.mjs'))),
      'Executing orchestrator differs from frozen harness',
    );
    git(rootB, 'merge-base', '--is-ancestor', A.commit, B.commit);
    const changed = git(rootB, 'diff', '--name-only', A.commit, B.commit).split('\n').filter(Boolean);
    const productionAllowed = new Set([
      'apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts',
      'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
      'apps/core/src/modules/source-evidence/source-evidence.ts',
      'apps/core/src/modules/source-evidence/source-evidence-span-view.ts',
      'apps/core/src/modules/context/worker/context-worker-selection.ts',
    ]);
    const production = productionChanges(changed);
    if (options.scope !== 'final' && production.some((file) => !productionAllowed.has(file)))
      throw new Error(`Out-of-scope production diff: ${production.filter((file) => !productionAllowed.has(file)).join(', ')}`);
    if (options.scope === 'p01' && production.some((file) => file.includes('/context/'))) throw new Error('P01 cannot include P02');
    if (options.scope === 'p02' && production.some((file) => !file.includes('/context/'))) throw new Error('P02 must compare against its accepted P01 base');
    const retained = { p01: production.some((file) => file.includes('source-evidence')), p02: production.some((file) => file.includes('/context/')) };
    if (options.scope === 'final') {
      const identityPath = exact(options['identity-manifest']);
      assert(
        ![rootA, rootB].some((root) => identityPath === root || identityPath.startsWith(root + path.sep)),
        'External manifest avoids commit/self-hash cycles',
      );
      const bytes = fs.readFileSync(identityPath);
      assert.equal(digest(bytes), options['identity-manifest-sha256']);
      const identityManifest = JSON.parse(bytes);
      const changedFiles = {},
        lockWithoutSqlitePatchHash = {};
      for (const [label, arm] of [
        ['A', A],
        ['B', B],
      ]) {
        changedFiles[label] = Object.fromEntries(
          [...changed].sort().map((file) => {
            const full = path.join(arm.root, file);
            return [file, fs.existsSync(full) ? digest(fs.readFileSync(full)) : null];
          }),
        );
        const patch = fs.readFileSync(path.join(arm.root, 'patches/better-sqlite3@13.0.3.patch'));
        const patchHash = digest(patch),
          lock = fs.readFileSync(path.join(arm.root, 'pnpm-lock.yaml'), 'utf8');
        assert.equal(lock.split(patchHash).length - 1, 3, label + ' exact SQLite patch occurrences');
        assert(lock.includes('better-sqlite3@13.0.3:') && lock.includes('path: patches/better-sqlite3@13.0.3.patch'));
        lockWithoutSqlitePatchHash[label] = digest(lock.split(patchHash).join('<FROZEN_SQLITE_PATCH>'));
      }
      validateFinalIdentityManifest(identityManifest, {
        A,
        B,
        changed,
        changedFiles,
        lockWithoutSqlitePatchHash,
        productionChanged: [...production].sort(),
        retained,
        platform: { os: process.platform, arch: process.arch },
      });
      save('reviewed-identity-manifest.json', identityManifest);
    }
    metadata = {
      schema: 'SAPILUME_CORE_CHAIN_BENCHMARK_V1',
      scope: options.scope,
      A,
      B,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      machine: { release: os.release(), cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem() },
      retained,
      plan,
      startedAt: new Date().toISOString(),
    };
    let localGate = null;
    const launch = async (root, executable, args, env, stem, timeout = 900000, segment = false) => {
      if (process.platform !== 'win32') {
        return owner.run(executable, args, { cwd: root, env, timeout, output: path.join(outputRoot, stem), segment });
      } else {
        const receiptPath = path.join(outputRoot, `${stem}.process.json`);
        const result = spawnSync(
          'pwsh',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-File',
            path.join(root, 'scripts/p2-windows-gate-process-owner.ps1'),
            '-Executable',
            executable,
            '-ArgumentsBase64',
            Buffer.from(JSON.stringify(args)).toString('base64'),
            '-WorkingDirectory',
            root,
            '-DeadlineMilliseconds',
            String(timeout),
            '-CleanupDeadlineMilliseconds',
            '30000',
            '-ReceiptPath',
            receiptPath,
          ],
          { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: timeout + 40000, maxBuffer: 1024 * 1024 },
        );
        fs.writeFileSync(path.join(outputRoot, `${stem}.log`), (result.stdout ?? '') + '\n' + (result.stderr ?? ''), { flag: 'wx' });
        const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
        if (
          result.error ||
          result.status !== receipt.directExitCode ||
          receipt.schema !== 'P2_GATE_PROCESS_RECEIPT_V1' ||
          receipt.cleanupStatus !== 'PASS' ||
          receipt.activeAfterCleanup !== 0 ||
          receipt.timedOut !== false ||
          (!segment && receipt.directExitCode !== 0)
        )
          throw new Error(`Windows segment ${stem} failed or cleanup unproven`);
        return { ...receipt, exitCode: receipt.directExitCode, error: null };
      }
    };
    const lockedArgs = archives.flatMap((argument) => [`--${argument}`, options[argument]]);
    for (const arm of rootA === rootB ? [A] : [A, B]) {
      await launch(
        arm.root,
        arm.node,
        ['scripts/run-locked-pnpm.mjs', ...lockedArgs, '--', 'exec', 'tsc', '-p', 'apps/core/tsconfig.core-chain-performance.json'],
        process.env,
        `typecheck-${arm === A ? 'A' : 'B'}`,
      );
    }
    if (options.scope === 'final') {
      const blueprintRoot = exact(options['blueprint-root']);
      assert.equal(git(blueprintRoot, 'status', '--porcelain'), '');
      const blueprintCommit = git(blueprintRoot, 'rev-parse', 'HEAD');
      assert.equal(JSON.parse(fs.readFileSync(path.join(blueprintRoot, 'manifest.json'), 'utf8')).status.current_product_head, B.commit);
      const gateLogPath = path.join(outputRoot, 'local-gate.log');
      // Redirect only the verbose root-gate output. The existing platform process owner
      // still owns the whole child tree, deadline, exit and cleanup; no failure is swallowed.
      const redirect = `import {openSync,closeSync} from 'node:fs';
        import {spawn} from 'node:child_process';
        const fd=openSync(process.argv[1],'wx');
        const child=spawn(process.execPath,process.argv.slice(2),{stdio:['ignore',fd,fd]});
        closeSync(fd);
        child.on('error',error=>{console.error(error);process.exitCode=1;});
        child.on('exit',(code,signal)=>{process.exitCode=signal?1:(code??1);});`;
      await launch(
        B.root,
        B.node,
        [
          '--input-type=module',
          '-e',
          redirect,
          gateLogPath,
          'scripts/run-locked-pnpm.mjs',
          ...lockedArgs,
          '--',
          'run',
          'check:p2-06-local',
          '--blueprint-root',
          blueprintRoot,
        ],
        process.env,
        'local-gate-process',
        12 * 60 * 60 * 1000,
      );
      // The aggregate may rebuild native binaries. Publish this checkout's own fresh
      // receipt before freezing matrix identity; source/toolchain identity must stay exact.
      await launch(B.root, B.node, ['scripts/run-locked-pnpm.mjs', ...lockedArgs, '--', 'run', 'build'], process.env, 'post-gate-build');
      const afterGate = identify(rootB);
      const { previousBuildReceiptHash, buildReceiptHash } = validateAfterGateIdentity(B, afterGate);
      // Source, native files and complete build outputs must match. A rebuilt
      // native is never silently accepted by changing the reviewed expectation.
      B.buildReceiptHash = buildReceiptHash;
      assert.deepEqual(identify(rootA), A, 'Baseline changed during complete root gate');
      assert.equal(git(blueprintRoot, 'status', '--porcelain'), '');
      assert.equal(git(blueprintRoot, 'rev-parse', 'HEAD'), blueprintCommit);
      const gateLog = fs.readFileSync(gateLogPath);
      const receiptLines = gateLog
        .toString('utf8')
        .split('\n')
        .filter((line) => line.startsWith('P2_LOCAL_GATE_PLAN_RECEIPT '));
      assert.equal(receiptLines.length, 1);
      const receipt = JSON.parse(receiptLines[0].slice('P2_LOCAL_GATE_PLAN_RECEIPT '.length));
      assert.equal(receipt.schema, 'P2_COMPLETE_GATE_PLAN_RECEIPT_V1');
      assert.equal(receipt.status, 'PASS');
      assert.deepEqual(receipt.counts, { total: 17, pass: 17, red: 0, blocked: 0 });
      assert.equal(receipt.results.length, 17);
      assert.ok(receipt.results.every((row) => row.status === 'PASS' && row.directStatus === 0 && row.timedOut === false));
      localGate = {
        candidateCommit: B.commit,
        candidateTree: B.tree,
        previousBuildReceiptHash,
        buildReceiptHash,
        blueprintCommit,
        receipt,
        logPath: gateLogPath,
        logSha256: digest(gateLog),
      };
      save('local-gate-receipt.json', localGate);
    }
    owner?.assertRunning();
    save('manifest.json', metadata);
    for (let i = 0; i < plan.length; i++) {
      owner?.assertRunning();
      const part = plan[i],
        arm = part.arm === 'A' ? A : B;
      const stem = `${String(i).padStart(4, '0')}-${part.arm}-${part.cell}-${part.block}-${part.segment}`;
      const output = path.join(outputRoot, `${stem}.json`);
      const env = {
        ...process.env,
        SAPILUME_PERF_CELL: part.cell,
        SAPILUME_PERF_BLOCK: String(part.block),
        SAPILUME_PERF_SEGMENT: part.segment,
        SAPILUME_PERF_WARMUPS: String(part.warmups),
        SAPILUME_PERF_SAMPLES: String(part.samples),
        SAPILUME_PERF_OUTPUT: output,
        SAPILUME_PERF_IDENTITY: JSON.stringify(arm),
        SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY: '1',
      };
      process.stdout.write(`${i + 1}/${plan.length} ${stem}\n`);
      const processReceipt = await launch(
        arm.root,
        arm.node,
        [
          'scripts/run-locked-pnpm.mjs',
          ...lockedArgs,
          '--',
          '--filter',
          '@sapilume/core',
          'exec',
          'vitest',
          'run',
          '--config',
          'vitest.performance.config.ts',
          '--reporter=default',
          '--reporter=json',
          `--outputFile=${path.join(outputRoot, `${stem}.vitest.json`)}`,
          testFile(part.cell),
          '-t',
          `^${part.cell}$`,
        ],
        env,
        stem,
        900000,
        true,
      );
      const record = JSON.parse(fs.readFileSync(output, 'utf8'));
      const testReceipt = JSON.parse(fs.readFileSync(path.join(outputRoot, `${stem}.vitest.json`), 'utf8'));
      const nativeReceipt = JSON.parse(fs.readFileSync(output + '.native.json', 'utf8'));
      validateNativeReceipt(nativeReceipt, arm, part);
      validateSegment(record, part, arm, processReceipt, testReceipt, fs.readFileSync(path.join(outputRoot, `${stem}.log`), 'utf8'));
      record.arm = part.arm;
      const partner = completed.find(
        (previous) =>
          previous.cell === record.cell &&
          previous.block === record.block &&
          previous.arm !== record.arm &&
          previous.segment.slice(1) === record.segment.slice(1),
      );
      if (partner) {
        assert.equal(partner.samples.length, record.samples.length);
        record.samples.forEach((sample, ordinal) => {
          assert.deepEqual(sample.oracle, partner.samples[ordinal].oracle, 'Business equivalence failed');
        });
      }
      owner?.assertRunning();
      completed.push(record);
    }
    const comparisons = [];
    for (const cell of new Set(plan.filter((part) => /^[AB][12]$/.test(part.segment)).map((part) => part.cell))) {
      const records = completed.filter((record) => record.cell === cell && /^[AB][12]$/.test(record.segment));
      const metrics = cell.startsWith('R')
        ? ['contextMs', 'selectionMs']
        : cell.startsWith('S')
          ? ['contextMs']
          : cell === 'W01'
            ? ['captureMs']
            : cell === 'W02'
              ? ['totalMs']
              : ['localEndToEndMs', 'contextMs'];
      for (const metric of metrics) {
        const result = compareSegments(records, metric);
        comparisons.push({ cell, metric, ...result, nonRegression: nonRegression(result) });
      }
    }
    for (const cell of [...FUNCTIONAL_CELLS, 'T02']) {
      const rows = completed.filter((record) => record.cell === cell);
      if (rows.length === 2) {
        assert.equal(rows[0].samples.length, rows[1].samples.length);
        for (let i = 0; i < rows[0].samples.length; i++) assert.deepEqual(rows[0].samples[i].oracle, rows[1].samples[i].oracle, `${cell} business equivalence`);
      }
    }
    const improvement = (cell, metric) => {
      const pooled = comparisons.find((row) => row.cell === cell && row.metric === metric);
      if (!pooled) return false;
      if (options.scope !== 'final') return pooled.ratio95[1] <= 0.9;
      const records = completed.filter((row) => row.cell === cell && /^[AB][12]$/.test(row.segment));
      const rounds = [0, 1, 2].map((block) => ({
        block,
        ...compareSegments(
          records.filter((row) => row.block === block),
          metric,
        ),
      }));
      return stableGainFromComparisons(rounds, pooled);
    };
    const needsP01 = options.scope === 'p01' || (options.scope === 'final' && retained.p01),
      needsP02 = options.scope === 'p02' || (options.scope === 'final' && retained.p02);
    const gates = {
      nonRegression: comparisons.every((row) => ['NO_REGRESSION', 'WITHIN_RESOLUTION'].includes(row.nonRegression)),
      p01: !needsP01 || improvement('S07', 'contextMs'),
      p02: !needsP02 || improvement('R03', 'selectionMs'),
      finalContext:
        options.scope !== 'final' ||
        (!retained.p01 && !retained.p02) ||
        (retained.p01 && improvement('S07', 'contextMs')) ||
        (retained.p02 && improvement('R03', 'contextMs')),
    };
    const failedBaselineSegments = completed
      .filter((record) => knownResourceFailures.has(record))
      .map(({ cell, block, segment, resources }) => ({ cell, block, segment, resources, status: 'FAILED', failureKind: 'CHILD_RSS_LIMIT' }));
    const performanceStatus = Object.values(gates).every(Boolean)
      ? 'PASS'
      : comparisons.some((row) => row.nonRegression === 'REGRESSION')
        ? 'REJECTED'
        : 'INCONCLUSIVE';
    const candidateRepairAccepted = failedBaselineSegments.length > 0 && options.scope === 'final' && localGate !== null && performanceStatus === 'PASS';
    const cold = completed.filter((record) => record.segment === 'COLD');
    const report = {
      ...metadata,
      completedSegments: completed.length,
      comparisons,
      gates,
      cold: cold.length
        ? Object.fromEntries(
            ['A', 'B'].map((arm) => [
              arm,
              distribution(cold.filter((record) => record.arm === arm).flatMap((record) => record.samples.map((sample) => sample.startupMs))),
            ]),
          )
        : null,
      baselineResourceStatus: failedBaselineSegments.length ? 'FAIL' : 'PASS',
      failedBaselineSegments,
      performanceStatus,
      candidateRepairAccepted,
      localGate,
      status: failedBaselineSegments.length ? 'BASE_RESOURCE_FAILED' : performanceStatus,
    };
    owner?.assertRunning();
    save('report.json', report);
    owner?.assertRunning();
    return report.status === 'PASS' || report.candidateRepairAccepted ? 0 : 2;
  } catch (error) {
    persistBenchmarkFailure(
      save,
      {
        scope: options.scope,
        metadata,
        completedSegments: completed.length,
        plannedSegments: plan.length,
        next: plan[completed.length],
        owner: owner?.export() ?? { status: 'NOT_STARTED_OR_EXISTING_WINDOWS_OWNER' },
      },
      error,
    );
    return 1;
  } finally {
    owner?.close();
  }
}

const { pathToFileURL } = await import('node:url');
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await runBenchmark(parseArguments(process.argv.slice(2)));
  } catch (error) {
    process.exitCode = 1;
    reportBenchmarkError(error);
  }
}
