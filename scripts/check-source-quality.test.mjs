import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import test from 'node:test';
import { analyzePhysicalSourceText, analyzeSourceText, checkSourceQuality, normalizeRepoRelativePath } from './check-source-quality.mjs';
import { formatterOwner, nativeSourcePaths } from './format-native-sources.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');

test('native formatter includes measurement sources while excluding generated native build trees', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-native-sources-'));
  try {
    const bridge = join(root, 'packages/agent-connector-bridge/native');
    const performance = join(root, 'apps/core/performance/native');
    const capability = join(root, 'apps/core/src/adapters/capability-runtime/native');
    const directories = [bridge, performance, capability];
    for (const directory of directories) {
      mkdirSync(join(directory, 'build/Release'), { recursive: true });
      writeFileSync(join(directory, 'reader.cc'), 'int reader() { return 1; }\n');
      writeFileSync(join(directory, 'reader.h'), 'int reader();\n');
      writeFileSync(join(directory, 'build/Release/generated.cc'), 'generated source\n');
      writeFileSync(join(directory, 'binding.gyp'), '{}\n');
    }
    assert.deepEqual(nativeSourcePaths(root), directories.flatMap((directory) => [join(directory, 'reader.cc'), join(directory, 'reader.h')]).sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('native formatter honors the selected Windows installation without changing Darwin ownership', () => {
  const installation = join(tmpdir(), 'selected-vs');
  const noDiscovery = () => assert.fail('an explicit owner must not invoke discovery');
  assert.deepEqual(formatterOwner('win32', { VSINSTALLDIR: installation }, noDiscovery), {
    command: join(installation, 'VC', 'Tools', 'Llvm', 'x64', 'bin', 'clang-format.exe'),
    prefix: [],
  });
  assert.deepEqual(formatterOwner('darwin', { VSINSTALLDIR: installation }, noDiscovery), { command: 'xcrun', prefix: ['clang-format'] });
  assert.throws(() => formatterOwner('win32', { VSINSTALLDIR: '' }, noDiscovery), /owner root must be absolute/u);
  assert.throws(() => formatterOwner('win32', { VSINSTALLDIR: 'relative-owner' }, noDiscovery), /owner root must be absolute/u);
  assert.throws(() => formatterOwner('linux', {}, noDiscovery), /unsupported/u);
});

test('native formatter uses Visual Studio discovery only when no installation was selected', () => {
  const programFiles = join(tmpdir(), 'program-files');
  const command = join(tmpdir(), 'discovered-vs', 'clang-format.exe');
  const located = formatterOwner('win32', { 'ProgramFiles(x86)': programFiles }, (executable, args) => {
    assert.equal(executable, join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'));
    assert.deepEqual(args, ['-latest', '-products', '*', '-find', 'VC\\Tools\\Llvm\\x64\\bin\\clang-format.exe']);
    return { status: 0, stdout: `${command}\r\n` };
  });
  assert.deepEqual(located, { command, prefix: [] });
  assert.throws(() => formatterOwner('win32', {}, () => assert.fail('missing root')), /owner root is unavailable/u);
  assert.throws(
    () => formatterOwner('win32', { 'ProgramFiles(x86)': programFiles }, () => ({ status: 1, stdout: '' })),
    /pinned Visual Studio clang-format is unavailable/u,
  );
});

test('native formatter rejects an unavailable explicitly selected installation without a fallback', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-formatter-owner-'));
  try {
    const result = spawnSync(process.execPath, [join(repositoryRoot, 'scripts/format-native-sources.mjs'), '--check'], {
      env: { ...process.env, VSINSTALLDIR: root },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /clang-format receipt mismatch/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checks out identical LF text and unchanged binary bytes with Windows and POSIX Git defaults', () => {
  for (const autocrlf of ['true', 'false']) {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-checkout-lines-'));
    try {
      const git = (...args) => {
        const result = spawnSync('git', ['-c', `core.autocrlf=${autocrlf}`, ...args], { cwd: root, encoding: 'utf8' });
        assert.equal(result.status, 0, `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
      };
      git('init');
      writeFileSync(join(root, '.gitattributes'), readFileSync(join(repositoryRoot, '.gitattributes')));
      const files = new Map([
        ['.node-version', Buffer.from('24.19.0\n')],
        ['owner.ts', Buffer.from('export const owner = {\n  active: true,\n};\n')],
        ['workflow.yml', Buffer.from('on:\n  workflow_dispatch:\n')],
        ['registry.json', Buffer.from('{\n  "version": 1\n}\n')],
        ['migration.sql', Buffer.from('SELECT 1;\n')],
        ['native.cc', Buffer.from('int main() {\n  return 0;\n}\n')],
        ['asset.bin', Buffer.from([0, 13, 10, 255, 1, 10])],
      ]);
      for (const [path, bytes] of files) writeFileSync(join(root, path), bytes);
      git('add', '.');
      for (const path of files.keys()) rmSync(join(root, path));
      git('checkout-index', '--all');
      for (const [path, bytes] of files) assert.deepEqual(readFileSync(join(root, path)), bytes, `${autocrlf}: ${path}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('can be imported without a direct-run argv path', () => {
  const moduleUrl = new URL('./check-source-quality.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(moduleUrl)});`], {
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `${child.stdout ?? ''}\n${child.stderr ?? ''}`);
});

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

test('classifies equivalent Windows and POSIX repository paths identically at production and validation boundaries', () => {
  assert.equal(
    normalizeRepoRelativePath('C:\\repo', 'C:\\repo\\apps\\core\\performance\\helper.ts', win32),
    normalizeRepoRelativePath('/repo', '/repo/apps/core/performance/helper.ts', posix),
  );

  const root = mkdtempSync(join(tmpdir(), 'sapilume-source-category-'));
  try {
    const productionRoot = join(root, 'apps', 'core', 'src');
    const performanceRoot = join(root, 'apps', 'core', 'performance');
    mkdirSync(productionRoot, { recursive: true });
    mkdirSync(performanceRoot, { recursive: true });
    writeFileSync(join(productionRoot, 'production-helper.ts'), Array.from({ length: 801 }, () => '// production').join('\n'));
    writeFileSync(join(performanceRoot, 'bounded-helper.ts'), Array.from({ length: 1_300 }, () => '// validation').join('\n'));
    writeFileSync(join(performanceRoot, 'oversized-helper.ts'), Array.from({ length: 1_301 }, () => '// validation').join('\n'));

    const failures = checkSourceQuality(root).join('\n');
    assert.match(failures, /apps\/core\/src\/production-helper\.ts: lines 801 > 800/u);
    assert.doesNotMatch(failures, /bounded-helper/u);
    assert.match(failures, /apps\/core\/performance\/oversized-helper\.ts: lines 1301 > 1300/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
