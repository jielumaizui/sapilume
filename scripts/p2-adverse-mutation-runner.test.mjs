import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import test from 'node:test';
import {
  classifyMutationResult,
  mutationDependencyLinks,
  mutationScratchTemplate,
  normalizeMutationTestOutput,
  replaceMutationTargetExactly,
} from './p2-adverse-mutation-runner.mjs';
import { mutations as directoryScanIdentity } from './p2-adverse-mutations/directory-scan-identity.mjs';
import { mutations as p5DecisionDelivery } from './p2-adverse-mutations/p5-decision-delivery.mjs';
import { mutations as p5DecisionSupport } from './p2-adverse-mutations/p5-decision-support.mjs';
import { mutations as p5JudgmentEvidence } from './p2-adverse-mutations/p5-judgment-evidence.mjs';
import { isWindowsProcessStartupFailure } from './p2-gate-runtime.mjs';

function resultReport(tests) {
  return { reason: 'failed', unhandledErrors: [], hookFailures: [], modules: [{ file: 'src/owner.test.ts', errors: [], tests }] };
}

test('requires a same-selection target assertion instead of any failed test output', () => {
  const passing = { name: 'target behavior', project: 'core', state: 'passed' };
  const assertion = { ...passing, state: 'failed', errors: [{ name: 'AssertionError', message: 'expected false to be true' }] };
  const baseline = resultReport([passing]);
  const mutation = { suite: 'src/owner.test.ts', testNamePattern: '^target behavior$' };
  const result = { status: 1, stdout: 'Tests  1 failed', stderr: '', report: resultReport([assertion]) };
  assert.equal(classifyMutationResult(result, baseline, mutation).outcome, 'KILLED');
  const cases = [
    { ...result, report: undefined },
    { ...result, report: resultReport([]) },
    { ...result, report: resultReport([{ ...passing, state: 'skipped' }]) },
    { ...result, report: resultReport([{ ...assertion, errors: [{ name: 'Error', message: 'Test timed out in 50ms.' }] }]) },
    { ...result, report: resultReport([{ ...assertion, errors: [{ name: 'SyntaxError' }] }]) },
    { ...result, report: { ...result.report, hookFailures: [{ name: 'beforeEach' }] } },
    { ...result, report: { ...result.report, unhandledErrors: [{ name: 'Error' }] } },
    { ...result, report: { ...result.report, reason: 'interrupted' } },
    { ...result, report: resultReport([{ ...assertion, name: 'unrelated behavior' }]) },
    { ...result, report: resultReport([passing]) },
    { ...result, signal: 'SIGTERM', status: null },
    { ...result, error: new Error('spawn failure') },
    { ...result, status: 0xc0000142 },
    { ...result, status: 139 },
    { ...result, status: 124 },
  ];
  for (const invalid of cases) assert.equal(classifyMutationResult(invalid, baseline, mutation).outcome, 'INCONCLUSIVE');
  assert.equal(classifyMutationResult(result, baseline, { suite: mutation.suite }).outcome, 'INCONCLUSIVE');
  const expandedBaseline = resultReport([passing, { ...passing, name: 'unrelated behavior' }]);
  const unrelated = { ...result, report: resultReport([passing, { ...assertion, name: 'unrelated behavior' }]) };
  assert.equal(classifyMutationResult(unrelated, expandedBaseline, mutation).outcome, 'INCONCLUSIVE');
  const fullSuiteMutation = { suite: mutation.suite, expectedFailureTestPattern: '^target behavior$' };
  assert.equal(classifyMutationResult(unrelated, expandedBaseline, fullSuiteMutation).outcome, 'INCONCLUSIVE');
  assert.equal(
    classifyMutationResult({ ...result, report: resultReport([assertion, { ...passing, name: 'unrelated behavior' }]) }, expandedBaseline, fullSuiteMutation)
      .outcome,
    'KILLED',
  );
  const skippedBaseline = resultReport([{ ...passing, state: 'skipped' }]);
  assert.equal(classifyMutationResult({ ...result, report: skippedBaseline }, skippedBaseline, mutation).outcome, 'INCONCLUSIVE');
  const moduleFailure = resultReport([assertion]);
  moduleFailure.modules[0].errors.push({ name: 'SyntaxError' });
  assert.equal(classifyMutationResult({ ...result, report: moduleFailure }, baseline, mutation).outcome, 'INCONCLUSIVE');
  const parameterizedBaseline = resultReport([
    { ...passing, id: 'case-0' },
    { ...passing, id: 'case-1' },
  ]);
  const parameterizedFailure = resultReport([
    { ...assertion, id: 'case-0' },
    { ...passing, id: 'case-1' },
  ]);
  assert.equal(classifyMutationResult({ ...result, report: parameterizedFailure }, parameterizedBaseline, mutation).outcome, 'KILLED');
  parameterizedFailure.modules[0].tests[0].id = 'different-case';
  assert.equal(classifyMutationResult({ ...result, report: parameterizedFailure }, parameterizedBaseline, mutation).outcome, 'INCONCLUSIVE');
});

test('keeps explicit coverage policy checks distinct from behavior kills', () => {
  const passing = resultReport([{ name: 'target', project: 'web', state: 'passed' }]);
  const result = { status: 1, stdout: 'Coverage for statements owner.ts below threshold', report: passing };
  const mutation = { coverage: true, failurePattern: /Coverage for statements owner.ts below threshold/u };
  assert.equal(classifyMutationResult(result, passing, mutation).outcome, 'INCONCLUSIVE');
  assert.equal(classifyMutationResult(result, passing, { ...mutation, expectedFailureKind: 'COVERAGE_THRESHOLD' }).outcome, 'COVERAGE_REJECTED');
});

test('preserves actual Vitest assertion, timeout and hook failure categories', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-mutation-reporter-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const vitestRoot = resolve('apps/core/node_modules/vitest');
  const reportPath = join(root, 'result.json');
  writeFileSync(
    join(root, 'vitest.config.mjs'),
    `export default {
    resolve: { alias: { vitest: ${JSON.stringify(join(vitestRoot, 'dist/index.js'))} } },
    test: { include: ['*.test.js'], maxWorkers: 1, testTimeout: 50 }
  };`,
  );
  writeFileSync(
    join(root, 'categories.test.js'),
    `
    import { test, expect, describe, beforeEach, afterEach } from 'vitest';
    test('target assertion', () => expect(1).toBe(2));
    test('timeout', async () => new Promise(() => {}));
    test('runtime error', () => { throw new TypeError('not an assertion'); });
    test.each([1, 2])('same named parameter', () => expect(true).toBe(true));
    test.skip('skipped target', () => expect(1).toBe(2));
    describe('setup', () => {
      beforeEach(() => expect(1).toBe(2));
      test('never reaches body', () => expect(true).toBe(true));
    });
    describe('cleanup', () => {
      afterEach(() => expect(1).toBe(2));
      test('body passes', () => expect(true).toBe(true));
    });
    describe('valid hook', () => {
      afterEach(() => expect(true).toBe(true));
      test('body assertion', () => expect(1).toBe(2));
    });
  `,
  );
  const result = spawnSync(
    process.execPath,
    [
      join(vitestRoot, 'vitest.mjs'),
      'run',
      '--root',
      root,
      '--config',
      join(root, 'vitest.config.mjs'),
      '--reporter=default',
      `--reporter=${resolve('scripts/vitest-execution-reporter.mjs')}`,
    ],
    { cwd: root, env: { ...process.env, SAPILUME_MUTATION_REPORT: reportPath }, encoding: 'utf8', timeout: 30_000, windowsHide: true },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(normalizeMutationTestOutput(result.stdout + result.stderr), /Tests\s+\d+ failed/u);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const cases = report.modules.flatMap((module) => module.tests);
  assert.equal(cases.find((item) => item.name === 'target assertion').errors[0].name, 'AssertionError');
  assert.match(cases.find((item) => item.name === 'timeout').errors[0].message, /timed out/u);
  assert.equal(cases.find((item) => item.name === 'runtime error').errors[0].name, 'TypeError');
  assert.equal(cases.find((item) => item.name === 'skipped target').state, 'skipped');
  assert.deepEqual(report.hookFailures.map((hook) => hook.name).sort(), ['afterEach', 'beforeEach']);
  const repeated = cases.filter((item) => item.name === 'same named parameter');
  assert.equal(repeated.length, 2);
  assert.equal(new Set(repeated.map((item) => item.id)).size, 2);
});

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
  assert.equal(mutationScratchTemplate(temporaryDirectory, repositoryRoot, 'win32', 'D:\\audit\\temp'), 'D:\\audit\\temp\\s2m-');
  assert.equal(mutationScratchTemplate(temporaryDirectory, repositoryRoot, 'darwin', '/audit/temp'), join('/audit/temp', 's2m-'));
  assert.throws(() => mutationScratchTemplate(temporaryDirectory, repositoryRoot, 'win32', 'relative'), /must be absolute/);
});

test('directory identity mutations remain bound to the current production guards', () => {
  for (const mutation of directoryScanIdentity) {
    const source = readFileSync(resolve(import.meta.dirname, '..', mutation.target), 'utf8');
    const mutated = replaceMutationTargetExactly(source, mutation.search, mutation.replacement, mutation.name, mutation.target);
    assert.notEqual(mutated, source, mutation.name);
  }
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
    'target.ts',
  );
  assert.match(mutated, /const result = values\.every\(\(\) => true\);/u);
});

test('mutation targets still reject missing and repeated syntax', () => {
  assert.throws(() => replaceMutationTargetExactly('const value = 1;', 'const absent = 1;', 'const absent = 2;', 'missing', 'target.ts'), /exactly once/u);
  assert.throws(() => replaceMutationTargetExactly('check(owner); check(owner);', 'check(owner);', 'check(false);', 'repeated', 'target.ts'), /exactly once/u);
});

const matchingCases = [
  ['incomplete if', 'function f(x:number) { if (x > 0) { return x; } return 0; }', 'if (x>0) {', 'target.ts'],
  ['method', 'class X { f () { return 1; } }', 'f() { return 1; }', 'target.ts'],
  ['object member', 'const obj = { a: 1, b: 2 };', 'a:1,', 'target.ts'],
  ['regex hash', 'const rx = /[#]foo\\s+/u;', 'const rx=/[#]foo\\s+/u;', 'target.ts'],
  ['division', 'const f = (a:number,b:number) => a / b;', 'a/b', 'target.ts'],
  ['template interpolation', 'const text = `hello ${a + b}`;', 'a+b', 'target.ts'],
  ['empty template head', 'const s = `${x}`;', '${ x }', 'target.ts'],
  ['empty template middle', 'const s = `${x}${y}`;', '${ y }', 'target.ts'],
  ['tsx attribute', 'const X = <Box color="red" disabled={x > 1}>Hello world</Box>;', 'disabled={x>1}', 'target.tsx'],
  ['exact comment', 'const /* keep */ x = 1;', 'const /* keep */ x = 1;', 'target.ts'],
  ['exact SQL', 'SELECT  x FROM table;', 'SELECT  x', 'target.sql'],
];
for (const [name, source, search, target] of matchingCases) {
  test(`locates original contextual anchor: ${name}`, () => {
    const replacement = '__changed__';
    const patched = replaceMutationTargetExactly(source, search, replacement, name, target);
    assert.equal(patched.split(replacement).length, 2);
    assert.notEqual(patched, source);
  });
}
const rejectedCases = [
  ['ASI return', 'function f(){ return value; }', 'return\nvalue;'],
  ['ASI postfix', 'function f(){ x++; y(); }', 'x\n++;'],
  ['overlapping literal', "const x = 'aaa';", 'aa'],
  ['empty', 'const x = 1;', ''],
  ['blank', 'const x = 1;', ' \n\t'],
  ['jsx text', 'const X = <Box>Hello world</Box>;', 'Hello  world', 'target.tsx'],
  ['string content', 'const x = "a b";', '"a  b"'],
  ['regex content', 'const x = /a b/;', '/a  b/'],
  ['identifier joining', 'const x = typeof foo;', 'typeoffoo'],
  ['ambiguous', 'function f(){x();x();}', 'x ( ) ;'],
  ['changed token', 'const x = a + b;', 'a - b'],
  ['invalid context', 'function f(){ if(a){ b(); }}', 'if(a){{'],
  ['source comment', 'const /* keep */ x = 1;', 'const x=1;'],
  ['source pragma', 'function f(){\n// @ts-expect-error\nconst x: string = 1;\n}', 'function f(){const x:string=1;}'],
  ['search pragma', 'const x = 1;', 'const /* @__PURE__ */ x=1;'],
  ['SQL whitespace', 'SELECT x FROM table;', 'SELECT  x', 'target.sql'],
  ['malformed source', 'const = 1;', 'const=1;'],
];
for (const [name, source, search, target = 'target.ts'] of rejectedCases) {
  test(`rejects unsafe contextual anchor: ${name}`, () => {
    assert.throws(() => replaceMutationTargetExactly(source, search, 'changed', name, target), /exactly once|must not be empty|preflight failed/u);
  });
}

test('preserves source boundaries and never slices non-shared replacement characters', () => {
  const source = 'function f() {\n  x (1);\n}';
  assert.equal(replaceMutationTargetExactly(source, '\n  x(1);\n', '\n  y(2);\n', 'included boundary', 'target.ts'), 'function f() {\n  y(2);\n}');
  assert.equal(replaceMutationTargetExactly(source, '    x(1);\n\n', '    y(2);\n\n', 'retained boundary', 'target.ts'), 'function f() {\n  y(2);\n}');
  assert.equal(replaceMutationTargetExactly(source, '    x(1);\n\n', 'z();', 'different replacement', 'target.ts'), 'function f() {\n  z();\n}');
  assert.equal(replaceMutationTargetExactly('x (1);', 'x(1);', '', 'empty replacement', 'target.ts'), '');
});

test('bounds exact and contextual input and candidate work before executing any mutation', () => {
  for (const target of ['target.ts', 'target.sql']) {
    assert.throws(() => replaceMutationTargetExactly(' '.repeat(2 * 1024 * 1024) + 'x', 'x', 'y', 'source bound', target), /exceeds 2 MiB/u);
    assert.throws(() => replaceMutationTargetExactly('x', ' '.repeat(2 * 1024 * 1024) + 'x', 'y', 'search bound', target), /exceeds 2 MiB/u);
  }
  assert.throws(() => replaceMutationTargetExactly('x();'.repeat(9), 'x ( );', 'y();', 'candidate bound', 'target.ts'), /exceeds 8 candidate contexts/u);
  const tooManyTokens = `const values = [${'0,'.repeat(125_000)}];`;
  assert.throws(() => replaceMutationTargetExactly(tooManyTokens, 'const values=[', 'const values=[];', 'token bound', 'target.ts'), /exceeds 250000 tokens/u);
});

test('parser deadline and output cap terminate the owned child and fail preflight', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-matcher-limits-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const scenario of ['deadline', 'output']) {
    const pidPath = join(root, `${scenario}.pid`);
    const runner = new URL('./p2-adverse-mutation-runner.mjs', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const original = cp.execFileSync;
      cp.execFileSync = (executable, args, options) => {
        assert.equal(args[0], '--max-old-space-size=128');
        assert.ok(args[1].endsWith('p2-mutation-target-worker.mjs'));
        assert.equal(options.timeout, 2000);
        assert.equal(options.maxBuffer, 65536);
        assert.equal(options.killSignal, 'SIGKILL');
        const payload = JSON.parse(options.input);
        assert.equal(payload.target, 'limits.ts');
        return original(executable, [args[0], '--input-type=module', '--eval',
          ${JSON.stringify(`import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`)} +
          ${JSON.stringify(scenario === 'deadline' ? 'while (true) {}' : 'writeFileSync(1, "x".repeat(128 * 1024)); while (true) {}')}
        ], options);
      };
      syncBuiltinESMExports();
      const { replaceMutationTargetExactly } = await import(${JSON.stringify(runner)});
      assert.throws(() => replaceMutationTargetExactly('const x = 1;', 'const x=1;', 'const x=2;', 'limits', 'limits.ts'),
        error => /mutation parser preflight failed/.test(error.message) &&
          error.cause.code === ${JSON.stringify(scenario === 'deadline' ? 'ETIMEDOUT' : 'ENOBUFS')});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const pid = Number(readFileSync(pidPath, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('normalizes diagnostic output without treating formatted text as execution evidence', () => {
  assert.match(normalizeMutationTestOutput('\u001b[31mTests  1 failed\u001b[39m'), /Tests\s+\d+ failed/u);
});

test('collects both surviving mutations before failing and preserves the product source', () => {
  const target = 'apps/core/src/adapters/sqlite/context-repository.ts';
  const original = readFileSync(new URL(`../${target}`, import.meta.url), 'utf8');
  const search = "if (deletionGeneration !== prepared.retrievalTrace.deletionGeneration) return 'INDEX_STALE';";
  const mutations = ['first survivor', 'second survivor'].map((name, index) => ({
    compiled: index === 1,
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
    receipts.filter((receipt) => receipt.mutation).map(({ mutation, outcome, targetRestored }) => ({ mutation, outcome, targetRestored })),
    mutations.map(({ name }) => ({ mutation: name, outcome: 'SURVIVED', targetRestored: true })),
    result.stdout + result.stderr,
  );
  const baselines = receipts.filter((receipt) => receipt.baselineSelection);
  assert.equal(baselines.length, 1);
  assert.equal(baselines[0].actualExitCode, 0);
  for (const receipt of receipts.filter((item) => item.baselineSelection || item.mutation)) {
    assert.doesNotMatch(receipt.stderr ?? '', /Verifying lockfile|install that runs before scripts|packages.*install\$/u);
  }
  assert.equal(baselines[0].testReport.modules.flatMap((module) => module.tests).filter((test) => test.state === 'passed').length, 1);
  assert.ok(baselines[0].stdout.length > 0);
  assert.match(baselines[0].execution.productCommit, /^[a-f0-9]{40}$/u);
  assert.match(baselines[0].execution.sourceInventorySha256, /^[a-f0-9]{64}$/u);
  assert.equal(baselines[0].execution.platform, process.platform);
  for (const receipt of receipts.filter((item) => item.baselineSelection || item.mutation || item.mutationTimings)) {
    assert.deepEqual(receipt.execution, baselines[0].execution);
  }
  const timing = receipts.find((receipt) => receipt.mutationTimings)?.mutationTimings;
  assert.ok(timing.durationMs > 0);
  const stages = timing.stages;
  for (const stage of stages) {
    assert.equal(stage.completed, true);
    assert.ok(Number.isFinite(stage.durationMs) && stage.durationMs >= 0);
  }
  assert.deepEqual(
    stages.map(({ stage }) => stage),
    [
      'target-selection',
      'materialize',
      'artifact-copy',
      'artifact-copy',
      'baseline-selection',
      'baseline-test',
      'artifact-copy',
      'mutation-test',
      'target-restore',
      'build',
      'mutation-test',
      'target-restore',
      'compiled-output-remove',
      'artifact-copy',
      'scratch-cleanup',
    ],
  );
  for (const stage of stages.filter(({ stage }) => stage === 'materialize')) {
    assert.ok(stage.files > 0 && stage.bytes > 0);
  }
  for (const receipt of receipts.filter((receipt) => receipt.mutation)) {
    assert.match(receipt.originalSha256, /^[a-f0-9]{64}$/u);
    assert.equal(receipt.restoredSha256, receipt.originalSha256);
  }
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
