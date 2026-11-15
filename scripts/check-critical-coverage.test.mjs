import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkCriticalCoverage as checkCurrentCoverage } from './check-critical-coverage.mjs';
import { coverageSummaryDigest } from './test-execution-result.mjs';

const candidate = {
  buildOutputsSha256: 'c'.repeat(64),
  productCommit: 'a'.repeat(40),
  inputDigest: 'b'.repeat(64),
  platform: process.platform,
  architecture: process.arch,
  nodeVersion: process.version,
};
const checkCriticalCoverage = (options) => checkCurrentCoverage({ candidate, ...options });
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('binds equivalent empty truthiness summaries without weakening other coverage fields', () => {
  const summary = { total: { branchesTrue: { total: 0, covered: 0, skipped: 0, pct: 'Unknown' } } };
  const original = structuredClone(summary);
  const directory = structuredClone(summary);
  directory.total.branchesTrue.pct = 100;
  assert.equal(coverageSummaryDigest(summary), coverageSummaryDigest(directory));
  assert.deepEqual(summary, original);
  for (const [key, value] of [
    ['total', 1],
    ['covered', 1],
    ['skipped', 1],
    ['pct', 0],
  ]) {
    const changed = structuredClone(directory);
    changed.total.branchesTrue[key] = value;
    assert.notEqual(coverageSummaryDigest(summary), coverageSummaryDigest(changed));
  }
  for (const name of ['lines', 'branches', 'statements', 'functions']) {
    assert.notEqual(
      coverageSummaryDigest({ total: { [name]: original.total.branchesTrue } }),
      coverageSummaryDigest({ total: { [name]: directory.total.branchesTrue } }),
    );
  }
  const metrics = { lines: { total: 1, covered: 1, skipped: 0, pct: 100 } };
  assert.equal(coverageSummaryDigest({ 'src\\a.ts': metrics }), coverageSummaryDigest({ 'src/a.ts': metrics }));
  assert.notEqual(coverageSummaryDigest({ 'src/a.ts': metrics }), coverageSummaryDigest({}));
});

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-critical-coverage-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'coverage', 'sample'), { recursive: true });
  mkdirSync(join(root, 'apps', 'sample', 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  const source = 'export const entry = () => 1;\n';
  writeFileSync(join(root, 'apps', 'sample', 'src', 'entry.ts'), source);
  writeFileSync(join(root, 'apps', 'sample', 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'ESNext' }, include: ['src/**/*.ts'] }));
  writeFileSync(
    join(root, 'apps', 'sample', 'vitest.config.ts'),
    "export default { test: { coverage: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] } } };\n",
  );
  const testSource = "import { it, expect } from 'vitest'; import { entry } from './entry.js'; it('exercises entry', () => { expect(entry()).toBe(1); });\n";
  writeFileSync(join(root, 'apps', 'sample', 'src', 'entry.test.ts'), testSource);
  writeFileSync(
    join(root, 'coverage', 'sample', 'coverage-summary.json'),
    JSON.stringify({
      total: { lines: { total: 1, covered: 0, skipped: 0, pct: 0 } },
      [join(root, 'apps', 'sample', 'src', 'entry.ts')]: { lines: { total: 1, covered: 0, skipped: 0, pct: 0 } },
    }),
  );
  const owner = {
    sourceSha256: createHash('sha256').update(source).digest('hex'),
    evidence: [{ path: 'apps/sample/src/entry.test.ts', testSourceSha256: digest(testSource), testNamePatterns: ['^exercises entry$'] }],
  };
  writeFileSync(
    join(root, 'coverage', 'sample', 'test-results.json'),
    JSON.stringify({
      candidate,
      candidateUnchanged: true,
      reason: 'passed',
      unhandledErrors: [],
      hookFailures: [],
      summarySha256: coverageSummaryDigest(JSON.parse(readFileSync(join(root, 'coverage', 'sample', 'coverage-summary.json'), 'utf8'))),
      modules: [
        {
          file: 'apps/sample/src/entry.test.ts',
          sourceSha256: digest(testSource),
          errors: [],
          tests: [{ id: 'entry-test', name: 'exercises entry', state: 'passed' }],
        },
      ],
    }),
  );
  return { root, owner };
}

test('discovers every built workspace including a new connector without a coverage report', (context) => {
  const { root } = fixture(context);
  writeFileSync(join(root, 'apps', 'sample', 'package.json'), JSON.stringify({ scripts: { build: 'tsc' } }));
  const added = join(root, 'apps', 'new-connector');
  mkdirSync(join(added, 'src'), { recursive: true });
  writeFileSync(join(added, 'package.json'), JSON.stringify({ scripts: { build: 'tsc' } }));
  writeFileSync(join(added, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'ESNext' }, include: ['src/**/*.ts'] }));
  writeFileSync(join(added, 'vitest.config.ts'), readFileSync(join(root, 'apps', 'sample', 'vitest.config.ts')));
  writeFileSync(join(added, 'src', 'entry.ts'), 'export const entry = () => 2;\n');
  const result = checkCriticalCoverage({ root, ownership: {} });
  assert.deepEqual(result.production, ['apps/new-connector/src/entry.ts', 'apps/sample/src/entry.ts']);
  assert.match(result.failures.join('\n'), /missing coverage summary: coverage\/new-connector\/coverage-summary.json/u);
  assert.match(result.failures.join('\n'), /production source missing from coverage summary: apps\/new-connector\/src\/entry.ts/u);
  assert.match(result.failures.join('\n'), /unowned 0% production file: apps\/sample\/src\/entry.ts/u);
});

test('rejects every 0% production file without an alternate-evidence owner', (context) => {
  const { root } = fixture(context);
  const result = checkCriticalCoverage({ root, areas: ['sample'], ownership: {} });
  assert.match(result.failures.join('\n'), /unowned 0% production file/);
});

test('reports the full unowned denominator before the owner file exists', (context) => {
  const { root } = fixture(context);
  const result = checkCriticalCoverage({ root, areas: ['sample'] });
  assert.deepEqual(result.uncovered, ['apps/sample/src/entry.ts']);
  assert.match(result.failures.join('\n'), /unowned 0% production file/);
});

test('accepts an exact source digest bound to an executable assertion', (context) => {
  const { root, owner } = fixture(context);
  const result = checkCriticalCoverage({
    root,
    areas: ['sample'],
    ownership: { 'apps/sample/src/entry.ts': owner },
  });
  assert.deepEqual(result.failures, []);
});

test('rejects source drift and deletion of the bound assertion', (context) => {
  const { root, owner } = fixture(context);
  writeFileSync(join(root, 'apps', 'sample', 'src', 'entry.ts'), 'export const entry = () => 2;\n');
  writeFileSync(join(root, 'apps', 'sample', 'src', 'entry.test.ts'), 'entry();\n');
  const result = checkCriticalCoverage({
    root,
    areas: ['sample'],
    ownership: { 'apps/sample/src/entry.ts': owner },
  });
  assert.match(result.failures.join('\n'), /source changed without alternate-evidence review/);
  assert.match(result.failures.join('\n'), /reviewed executable evidence changed/);
});

test('can be imported without a direct-run argv path', () => {
  const moduleUrl = new URL('./check-critical-coverage.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(moduleUrl)});`], {
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `${child.stdout ?? ''}\n${child.stderr ?? ''}`);
});

test('rejects a total-only report and a runtime file omitted from a nonempty report', (context) => {
  const { root, owner } = fixture(context);
  const options = { root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } };
  writeFileSync(join(root, 'apps', 'sample', 'src', 'unreported.ts'), 'export const missing = 1;\n');
  assert.match(checkCriticalCoverage(options).failures.join('\n'), /production source missing.*unreported.ts/);
  writeFileSync(join(root, 'coverage', 'sample', 'coverage-summary.json'), JSON.stringify({ total: { lines: { total: 1, covered: 1, pct: 100 } } }));
  const result = checkCriticalCoverage(options);
  assert.match(result.failures.join('\n'), /production source missing.*entry.ts/);
  assert.match(result.failures.join('\n'), /production source missing.*unreported.ts/);
});

test('distinguishes pure types from emitted runtime code and rejects narrowing the coverage include', (context) => {
  const { root, owner } = fixture(context);
  writeFileSync(join(root, 'apps', 'sample', 'src', 'types.ts'), 'export interface Entry { value: string }\n');
  const options = { root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } };
  assert.deepEqual(checkCriticalCoverage(options).typeOnly, ['apps/sample/src/types.ts']);
  assert.deepEqual(checkCriticalCoverage(options).failures, []);
  writeFileSync(join(root, 'apps', 'sample', 'vitest.config.ts'), "export default { test: { coverage: { include: ['src/other.ts'], exclude: [] } } };\n");
  assert.match(checkCriticalCoverage(options).failures.join('\n'), /production file outside coverage include.*entry.ts/);
});

test('rejects skipped, missing, stale and wrong-platform alternate execution', (context) => {
  const { root, owner } = fixture(context);
  const path = join(root, 'coverage', 'sample', 'test-results.json');
  const original = JSON.parse(readFileSync(path, 'utf8'));
  for (const mutate of [
    (report) => {
      report.modules[0].tests[0].state = 'skipped';
    },
    (report) => {
      report.modules[0].tests = [];
    },
    (report) => {
      report.candidate.productCommit = 'c'.repeat(40);
    },
    (report) => {
      report.candidate.inputDigest = 'd'.repeat(64);
    },
    (report) => {
      report.candidate.platform = 'other';
    },
    (report) => {
      report.candidateUnchanged = false;
    },
    (report) => {
      report.modules[0].errors = [{ message: 'setup failed' }];
    },
  ]) {
    const report = structuredClone(original);
    mutate(report);
    writeFileSync(path, JSON.stringify(report));
    assert.notDeepEqual(checkCriticalCoverage({ root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } }).failures, []);
  }
  rmSync(path);
  assert.match(
    checkCriticalCoverage({ root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } }).failures.join('\n'),
    /missing execution result/,
  );
});

test('comments or removing the actual invocation cannot reuse a reviewed executable test result', (context) => {
  const { root, owner } = fixture(context);
  for (const source of ['// expect(entry()).toBe(1);\n', "import { it, expect } from 'vitest'; it('exercises entry', () => { expect(1).toBe(1); });\n"]) {
    writeFileSync(join(root, 'apps', 'sample', 'src', 'entry.test.ts'), source);
    assert.match(
      checkCriticalCoverage({ root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } }).failures.join('\n'),
      /reviewed executable evidence changed/,
    );
  }
});

test('keeps native-only sources in the denominator without counting a different host as execution', (context) => {
  const { root, owner } = fixture(context);
  const path = join(root, 'coverage', 'sample', 'test-results.json');
  const report = JSON.parse(readFileSync(path, 'utf8'));
  owner.runtimePlatforms = ['win32'];
  owner.platformSelector = { path: 'apps/sample/src/entry.ts', sourceSha256: owner.sourceSha256 };
  report.modules[0].tests[0].state = 'skipped';
  const options = { root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } };
  for (const platform of ['darwin', 'win32']) {
    report.candidate = { ...candidate, platform };
    writeFileSync(path, JSON.stringify(report));
    const result = checkCriticalCoverage({ ...options, candidate: report.candidate });
    assert.ok(result.production.includes('apps/sample/src/entry.ts'));
    if (platform === 'darwin') {
      assert.deepEqual(result.failures, []);
      assert.deepEqual(result.inactivePlatformSources, ['apps/sample/src/entry.ts']);
    } else {
      assert.match(result.failures.join('\n'), /required alternate test did not execute/);
      assert.deepEqual(result.inactivePlatformSources, []);
    }
  }
  owner.platformSelector.sourceSha256 = '0'.repeat(64);
  assert.match(checkCriticalCoverage({ ...options, candidate: report.candidate }).failures.join('\n'), /changed native platform ownership/);
});

test('retains cross-platform alternate ownership when this host directly covers the source', (context) => {
  const { root, owner } = fixture(context);
  const summaryPath = join(root, 'coverage', 'sample', 'coverage-summary.json');
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  for (const metrics of Object.values(summary)) metrics.lines = { total: 1, covered: 1, skipped: 0, pct: 100 };
  writeFileSync(summaryPath, JSON.stringify(summary));
  const reportPath = join(root, 'coverage', 'sample', 'test-results.json');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  report.summarySha256 = coverageSummaryDigest(summary);
  report.modules[0].tests[0].name = 'a direct in-process caller';
  writeFileSync(reportPath, JSON.stringify(report));
  const options = { root, areas: ['sample'], ownership: { 'apps/sample/src/entry.ts': owner } };
  assert.deepEqual(checkCriticalCoverage(options).failures, []);
  options.ownership['apps/sample/src/absent.ts'] = owner;
  assert.match(checkCriticalCoverage(options).failures.join('\n'), /stale alternate-evidence owner.*absent.ts/);
});
