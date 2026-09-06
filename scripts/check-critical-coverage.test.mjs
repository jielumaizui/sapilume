import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { checkCriticalCoverage } from './check-critical-coverage.mjs';

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-critical-coverage-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'coverage', 'sample'), { recursive: true });
  mkdirSync(join(root, 'apps', 'sample', 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  const source = 'export const entry = () => 1;\n';
  writeFileSync(join(root, 'apps', 'sample', 'src', 'entry.ts'), source);
  writeFileSync(join(root, 'tests', 'entry.test.ts'), 'expect(entry()).toBe(1);\n');
  writeFileSync(
    join(root, 'coverage', 'sample', 'coverage-summary.json'),
    JSON.stringify({
      total: { lines: { total: 1, covered: 0, skipped: 0, pct: 0 } },
      [join(root, 'apps', 'sample', 'src', 'entry.ts')]: { lines: { total: 1, covered: 0, skipped: 0, pct: 0 } },
    }),
  );
  const owner = {
    sourceSha256: createHash('sha256').update(source).digest('hex'),
    evidence: [{ path: 'tests/entry.test.ts', assertionMarkers: ['expect(entry()).toBe(1)'] }],
  };
  return { root, owner };
}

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
  writeFileSync(join(root, 'tests', 'entry.test.ts'), 'entry();\n');
  const result = checkCriticalCoverage({
    root,
    areas: ['sample'],
    ownership: { 'apps/sample/src/entry.ts': owner },
  });
  assert.match(result.failures.join('\n'), /source changed without alternate-evidence review/);
  assert.match(result.failures.join('\n'), /assertion marker is missing/);
});

test('can be imported without a direct-run argv path', () => {
  const moduleUrl = new URL('./check-critical-coverage.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(moduleUrl)});`], {
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `${child.stdout ?? ''}\n${child.stderr ?? ''}`);
});
