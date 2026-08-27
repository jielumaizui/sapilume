import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { analyzePhysicalSourceText, analyzeSourceText, checkSourceQuality } from './check-source-quality.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');

test('rejects compressed logic that attempts to evade the physical-line denominator', () => {
  const compressed = `export function compressed() { ${'if (value) value += 1; '.repeat(80)} }`;
  assert.match(analyzeSourceText('compressed.ts', compressed).join('\n'), /characters/);
});

test('rejects a function whose responsibility grows beyond the function-size denominator', () => {
  const oversized = `export function oversized(value: boolean) {\n${'  if (value) value = !value;\n'.repeat(501)}}`;
  const failures = analyzeSourceText('oversized.ts', oversized).join('\n');
  assert.match(failures, /function oversized lines/);
  assert.match(failures, /cyclomatic complexity/);
});

test('rejects a validation file beyond its explicit larger matrix boundary', () => {
  const oversized = `${'export const value = 1;\n'.repeat(1_301)}`;
  const limits = {
    fileBytes: 128 * 1024,
    fileLines: 1_300,
    lineCharacters: 160,
    fileAstNodes: 30_000,
    functionsPerFile: 250,
    functionLines: 500,
    functionAstNodes: 5_000,
    functionCyclomaticComplexity: 200,
    ignoreTestSuiteCallbacks: true,
  };
  assert.match(analyzeSourceText('matrix.test.ts', oversized, limits).join('\n'), /lines/);
});

test('accepts a bounded production function', () => {
  assert.deepEqual(analyzeSourceText('bounded.ts', 'export const bounded = (value: number) => value + 1;\n'), []);
});

test('applies the production physical boundary to native C and C++ sources', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-native-quality-'));
  try {
    const sourceRoot = join(root, 'packages', 'native');
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(join(sourceRoot, 'oversized.cc'), '// native production\n'.repeat(801));
    assert.match(checkSourceQuality(root).join('\n'), /oversized\.cc: lines 802 > 800/);
    assert.match(analyzePhysicalSourceText('// native production\n'.repeat(801)).join('\n'), /lines 802 > 800/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a floating promise from a locally owned async operation', () => {
  const source = 'async function persist(): Promise<void> {}\npersist();\n';
  assert.match(analyzeSourceText('floating.ts', source).join('\n'), /floating promise expression/);
  assert.deepEqual(analyzeSourceText('handled.ts', 'async function persist(): Promise<void> {}\nvoid persist();\n'), []);
});

test('static lint rejects an unused import', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-static-quality-'));
  try {
    const sourceRoot = join(root, 'apps', 'core', 'src');
    mkdirSync(sourceRoot, { recursive: true });
    const configuration = JSON.parse(readFileSync(join(repositoryRoot, 'biome.json'), 'utf8'));
    configuration.files.includes = ['**/*.ts'];
    configuration.linter.includes = ['**/*.ts'];
    writeFileSync(join(root, 'biome.json'), JSON.stringify(configuration));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['apps/**/*.ts'] }));
    writeFileSync(join(sourceRoot, 'unused-import.ts'), "import { readFile } from 'node:fs';\nexport const value = 1;\n");
    const binary = join(repositoryRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'biome.cmd' : 'biome');
    const lint = (path) => {
      if (process.platform !== 'win32') return spawnSync(binary, ['lint', '--config-path', root, path], { cwd: root, encoding: 'utf8' });
      const biomeEntry = createRequire(join(repositoryRoot, 'package.json')).resolve('@biomejs/biome/bin/biome');
      return spawnSync(process.execPath, [biomeEntry, 'lint', '--config-path', root, path], { cwd: root, encoding: 'utf8' });
    };
    const unused = lint('apps/core/src/unused-import.ts');
    const unusedOutput = `${unused.stdout ?? ''}\n${unused.stderr ?? ''}`;
    assert.notEqual(unused.status, 0, unusedOutput);
    assert.match(unusedOutput, /noUnusedImports/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
