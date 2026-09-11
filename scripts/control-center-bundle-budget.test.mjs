import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { CONTROL_CENTER_BUNDLE_BUDGET, assertControlCenterBundle, inspectControlCenterBundle } from './control-center-bundle-budget.mjs';

const SMALL_BUDGET = {
  entryRawBytes: 64,
  entryGzipBytes: 96,
  initialRawBytes: 128,
  initialGzipBytes: 192,
};

function fixture(records, assets, html = '') {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-bundle-budget-'));
  try {
    mkdirSync(join(root, '.vite'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, '.vite', 'manifest.json'), JSON.stringify(records));
    writeFileSync(join(root, 'index.html'), html);
    for (const [file, content] of Object.entries(assets)) {
      writeFileSync(join(root, 'assets', file), content);
    }
    return root;
  } catch (error) {
    if (process.platform === 'win32') {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'bundle fixture initialization and cleanup failed');
      }
    }
    throw error;
  }
}

function withFixture(records, assets, run, html = '') {
  const root = fixture(records, assets, html);
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('production thresholds are an explicit ratchet', () => {
  assert.deepEqual(CONTROL_CENTER_BUNDLE_BUDGET, {
    entryRawBytes: 460_800,
    entryGzipBytes: 143_360,
    initialRawBytes: 460_800,
    initialGzipBytes: 143_360,
  });
});

test('counts the complete static startup graph and excludes lazy entries', () => {
  withFixture(
    {
      'index.html': { file: 'assets/index.js', isEntry: true, imports: ['_vendor.js'], dynamicImports: ['route.tsx'] },
      '_vendor.js': { file: 'assets/vendor.js' },
      'route.tsx': { file: 'assets/route.js', isDynamicEntry: true },
    },
    { 'index.js': 'export{}', 'vendor.js': 'export{}', 'route.js': 'export{}' },
    (root) => {
      const report = inspectControlCenterBundle(root);
      assert.deepEqual(report.initialJavaScript.map(({ file }) => file).sort(), ['assets/index.js', 'assets/vendor.js']);
      assert.equal(report.staticallyLoadedDynamicEntries.length, 0);
      assert.doesNotThrow(() => assertControlCenterBundle(report, SMALL_BUDGET));
    },
  );
});

test('rejects an oversized entry instead of raising the warning threshold', () => {
  withFixture({ 'index.html': { file: 'assets/index.js', isEntry: true } }, { 'index.js': 'x'.repeat(65) }, (root) =>
    assert.throws(() => assertControlCenterBundle(inspectControlCenterBundle(root), SMALL_BUDGET), /entry raw: 65 > 64 bytes/),
  );
});

test('rejects an oversized compressed entry', () => {
  const content = randomBytes(128).toString('base64');
  withFixture({ 'index.html': { file: 'assets/index.js', isEntry: true } }, { 'index.js': content }, (root) =>
    assert.throws(
      () =>
        assertControlCenterBundle(inspectControlCenterBundle(root), {
          ...SMALL_BUDGET,
          entryRawBytes: 512,
          initialRawBytes: 512,
        }),
      /entry gzip/,
    ),
  );
});

test('cannot hide startup growth by moving bytes into a static vendor chunk', () => {
  withFixture(
    {
      'index.html': { file: 'assets/index.js', isEntry: true, imports: ['_vendor.js'] },
      '_vendor.js': { file: 'assets/vendor.js' },
    },
    { 'index.js': 'x'.repeat(40), 'vendor.js': 'y'.repeat(90) },
    (root) =>
      assert.throws(
        () =>
          assertControlCenterBundle(inspectControlCenterBundle(root), {
            ...SMALL_BUDGET,
            entryRawBytes: 100,
          }),
        /initial graph raw: 130 > 128 bytes/,
      ),
  );
});

test('rejects a lazy entry that becomes a startup dependency', () => {
  withFixture(
    {
      'index.html': { file: 'assets/index.js', isEntry: true, imports: ['route.tsx'] },
      'route.tsx': { file: 'assets/route.js', isDynamicEntry: true },
    },
    { 'index.js': 'export{}', 'route.js': 'export{}' },
    (root) =>
      assert.throws(() => assertControlCenterBundle(inspectControlCenterBundle(root), SMALL_BUDGET), /dynamic entries became startup dependencies: route\.tsx/),
  );
});

test('counts modulepreload bytes and rejects a prefetched dynamic entry', () => {
  withFixture(
    {
      'index.html': { file: 'assets/index.js', isEntry: true, dynamicImports: ['route.tsx'] },
      'route.tsx': { file: 'assets/route.js', isDynamicEntry: true },
    },
    { 'index.js': 'export{}', 'route.js': 'export{}' },
    (root) => {
      const report = inspectControlCenterBundle(root);
      assert.deepEqual(report.modulePreloadFiles, ['assets/route.js']);
      assert.equal(report.initialJavaScript.length, 2);
      assert.throws(() => assertControlCenterBundle(report, SMALL_BUDGET), /dynamic entries became startup dependencies: route\.tsx/);
    },
    '<link rel="modulepreload" href="/assets/route.js">',
  );
});
