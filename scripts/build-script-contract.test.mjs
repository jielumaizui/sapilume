import { API } from 'typescript/unstable/sync';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as ts from 'typescript/unstable/ast';
import { buildPerformanceNative } from './build-performance-native.mjs';

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
const coreScripts = JSON.parse(readFileSync(new URL('../apps/core/package.json', import.meta.url), 'utf8')).scripts;
const coreVitestConfig = readFileSync(new URL('../apps/core/vitest.config.ts', import.meta.url), 'utf8');
const webPerformanceConfig = readFileSync(new URL('../playwright.performance.config.ts', import.meta.url), 'utf8');

test('performance native build does not resolve or execute the native tool on unsupported platforms', () => {
  for (const platform of ['linux', 'freebsd']) {
    buildPerformanceNative({
      platform,
      resolveTool: () => assert.fail('unsupported platforms must not resolve node-gyp'),
      run: () => assert.fail('unsupported platforms must not start a compiler'),
    });
  }
});

for (const platform of ['darwin', 'win32'])
  test('performance native build uses the Core tool owner and the existing build environment exactly once', () => {
    const corePackage = JSON.parse(readFileSync(new URL('../apps/core/package.json', import.meta.url), 'utf8'));
    assert.equal(corePackage.devDependencies['node-gyp'], '^13.1.0');
    assert.equal(coreScripts.build.split(' && ').at(-1), 'node ../../scripts/build-performance-native.mjs');
    const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
    const tool = join(root, 'apps/core/node_modules/node-gyp/bin/node-gyp.js');
    let resolutions = 0;
    let calls = 0;
    buildPerformanceNative({
      platform,
      resolveTool: () => {
        resolutions += 1;
        return tool;
      },
      run: (command, args, options) => {
        calls += 1;
        assert.equal(command, process.execPath);
        assert.deepEqual(args, [tool, 'rebuild', '--directory', join(root, 'apps/core/performance/native')]);
        assert.equal(options.cwd, root);
        assert.equal(options.env, process.env);
        assert.equal(options.stdio, 'inherit');
        return { status: 0 };
      },
    });
    assert.equal(resolutions, 1);
    assert.equal(calls, 1);
  });

test('performance native build preserves startup errors and rejects failed or signalled compiler results without retry', () => {
  const original = new Error('compiler could not start');
  let calls = 0;
  assert.throws(
    () =>
      buildPerformanceNative({
        platform: 'darwin',
        resolveTool: () => 'node-gyp.js',
        run: () => {
          calls += 1;
          return { error: original, status: null, signal: null };
        },
      }),
    (error) => error === original,
  );
  assert.equal(calls, 1);
  for (const result of [
    { status: 1, signal: null },
    { status: null, signal: 'SIGTERM' },
  ]) {
    calls = 0;
    assert.throws(
      () =>
        buildPerformanceNative({
          platform: 'darwin',
          resolveTool: () => 'node-gyp.js',
          run: () => {
            calls += 1;
            return result;
          },
        }),
      /PERFORMANCE_NATIVE_BUILD_FAILED/u,
    );
    assert.equal(calls, 1);
  }
  assert.throws(
    () =>
      buildPerformanceNative({
        platform: 'darwin',
        resolveTool: () => {
          throw original;
        },
        run: () => assert.fail('resolution failed'),
      }),
    (error) => error === original,
  );
});

test('installed and packaged SQLite use the locally compiled overflow-page cache path', () => {
  const requireFromCore = createRequire(new URL('../apps/core/package.json', import.meta.url));
  const Database = requireFromCore('better-sqlite3');
  const packageRoot = dirname(requireFromCore.resolve('better-sqlite3/package.json'));
  const prebuild = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}.node`);
  const compiled = join(packageRoot, 'build', 'Release', 'better_sqlite3.node');
  const packaged = fileURLToPath(new URL('../apps/core/dist/development-executable/native/better_sqlite3.node', import.meta.url));
  const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
  assert.equal(digest(prebuild), digest(compiled));
  assert.equal(digest(packaged), digest(compiled));
  for (const options of [undefined, { nativeBinding: packaged }]) {
    const database = new Database(':memory:', options);
    try {
      assert.equal(database.prepare("SELECT sqlite_compileoption_used('DIRECT_OVERFLOW_READ')").pluck().get(), 0);
    } finally {
      database.close();
    }
  }
});

test('Core production input excludes test code while the test project retains its platform and renewal coverage', () => {
  const root = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/');
  const api = new API();
  try {
    const production = api.parseConfigFile(`${root}apps/core/tsconfig.json`);
    const tests = api.parseConfigFile(`${root}apps/core/tsconfig.test.json`);
    for (const path of [`${root}apps/core/src/test-support/evolution-mixed-renewal-fixture.ts`, `${root}apps/core/src/platform/macos-real.integration.ts`]) {
      assert.equal(production.fileNames.includes(path), false, path);
      assert.equal(tests.fileNames.includes(path), true, path);
    }
    const snapshot = api.updateSnapshot({ openProjects: [`${root}apps/core/tsconfig.json`] });
    try {
      const program = snapshot.getProject(`${root}apps/core/tsconfig.json`).program;
      for (const fileName of program.getSourceFileNames()) {
        if (!fileName.startsWith(root) || fileName.includes('/node_modules/')) continue;
        const source = program.getSourceFile(fileName);
        for (const statement of source.statements) {
          if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
          const specifier = statement.moduleSpecifier;
          if (specifier && ts.isStringLiteral(specifier)) assert.doesNotMatch(specifier.text, /^(?:vitest(?:\/|$)|@vitest\/)/u, source.fileName);
        }
      }
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
});

test('installed browser gates publish the verified stable runtime after the clean build', () => {
  assert.equal(scripts['test:e2e'], 'pnpm build && pnpm build:stable-runtime && playwright test');
  assert.equal(
    scripts['test:performance:p1-global:web'],
    'pnpm build && pnpm build:stable-runtime && playwright test --config playwright.performance.config.ts',
  );
});

test('Core coverage bounds worker contention without shrinking its test denominator', () => {
  assert.equal(coreScripts['test:coverage'], 'vitest run --coverage --maxWorkers=2');
});

test('Core regular tests mirror the formal worker bound without widening deadlines', () => {
  assert.match(coreVitestConfig, /maxWorkers: 2/u);
  assert.doesNotMatch(coreVitestConfig, /testTimeout|retry|passWithNoTests/u);
});

test('P4 through P6 performance use the existing root and browser gates without dropping earlier leaves', () => {
  assert.equal(
    scripts['test:performance:p4-evolution'],
    'pnpm build && pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p4-evolution.test.ts',
  );
  assert.deepEqual(scripts['test:performance'].split(' && '), [
    'node scripts/check-root-test-prerequisites.mjs performance',
    'pnpm test:performance:p1-global',
    'pnpm test:performance:p2-consolidation',
    'pnpm test:performance:p2-hybrid',
    'pnpm test:performance:p2-quality',
    'pnpm test:performance:p2-evidence-answer',
    'pnpm test:performance:p2-agents',
    'pnpm test:performance:p3-run',
    'pnpm test:performance:p4-evolution',
    'pnpm test:performance:p5-judgment-evidence',
    'pnpm test:performance:p6-capability',
    'pnpm test:performance:p2-platform-reliability',
  ]);
  assert.match(webPerformanceConfig, /testDir: '\.\/tests\/performance'/u);
  assert.doesNotMatch(webPerformanceConfig, /testMatch/u);
});

test('build and coverage source-map consumers reject hostile section offsets and preserve valid mappings', () => {
  const webRequire = createRequire(new URL('../apps/control-center/package.json', import.meta.url));
  const rootRequire = createRequire(import.meta.url);
  const postcssRequire = createRequire(createRequire(webRequire.resolve('vite')).resolve('postcss'));
  const magicastRequire = createRequire(createRequire(rootRequire.resolve('@vitest/coverage-v8')).resolve('magicast'));
  for (const consumer of [postcssRequire, magicastRequire]) {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
        const assert = require('node:assert/strict');
        const { SourceMapConsumer } = require(process.argv[1]);
        const map = { version: 3, sources: ['input.js'], names: [], mappings: 'AAAA' };
        const indexed = line => ({ version: 3, sections: [{ offset: { line, column: 0 }, map }] });
        const valid = new SourceMapConsumer(indexed(0));
        assert.equal(valid.originalPositionFor({ line: 1, column: 1 }).source, 'input.js');
        const mappings = [];
        valid.eachMapping(mapping => mappings.push(mapping));
        assert.equal(mappings[0].originalLine, 1);
        for (const offset of [1e12, Infinity, -1, 0.5]) {
          assert.throws(() => new SourceMapConsumer(indexed(offset)), /offset/i);
        }
      `,
        consumer.resolve('source-map-js'),
      ],
      { encoding: 'utf8', timeout: 3_000, maxBuffer: 16 * 1024 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
});
