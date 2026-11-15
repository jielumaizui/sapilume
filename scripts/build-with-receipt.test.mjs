import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { outputClosureManifest } from './build-output-closure.mjs';
import { buildEnvironment, canReuseReceipt, outputReceipts, runtimeProducts } from './build-with-receipt.mjs';

function writeRuntimeProducts(root) {
  for (const product of runtimeProducts) {
    const paths =
      product.kind === 'GRAPH'
        ? product.entries
        : (product.product === 'performance-source-runtime' ? ['source-runtime.mjs'] : ['package.json', 'candidate/main.mjs', 'core/main.mjs']).map(
            (leaf) => `${product.root}/${leaf}`,
          );
    for (const relativePath of paths) {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `built:${relativePath}\n`);
    }
  }
}

test('private performance runtime and its shared generation assets must all match the build receipt', () => {
  assert.deepEqual(
    runtimeProducts.find((product) => product.product === 'performance-source-runtime'),
    {
      product: 'performance-source-runtime',
      kind: 'TREE',
      root: 'apps/core/performance/build',
    },
  );
  const root = mkdtempSync(join(tmpdir(), 'sapilume-performance-runtime-receipt-'));
  const library = 'apps/core/performance/build/source-runtime.mjs';
  const assets = [
    'apps/core/dist/development-executable/native/better_sqlite3.node',
    'apps/core/dist/development-executable/core/worker/context-worker-entry.js',
  ];
  try {
    writeRuntimeProducts(root);
    for (const asset of assets) {
      mkdirSync(dirname(join(root, asset)), { recursive: true });
      writeFileSync(join(root, asset), 'same-candidate-asset\n');
    }
    const receipt = { schema: 'SAPILUME_BUILD_RECEIPT_V3', environment: buildEnvironment(), inputDigest: 'inputs', outputs: outputReceipts(root) };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
    for (const path of [library, ...assets]) {
      const original = path === library ? `built:${library}\n` : 'same-candidate-asset\n';
      rmSync(join(root, path));
      assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
      writeFileSync(join(root, path), 'tampered\n');
      assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
      writeFileSync(join(root, path), original);
      assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function assertDarwinNativeOutput(productName, relativePath) {
  const product = runtimeProducts.find((entry) => entry.product === productName);
  if (process.platform !== 'darwin') {
    assert.equal(product, undefined);
    return;
  }
  assert.deepEqual(product, { product: productName, kind: 'GRAPH', entries: [relativePath] });
  const root = mkdtempSync(join(tmpdir(), 'sapilume-native-output-receipt-'));
  try {
    writeRuntimeProducts(root);
    const receipt = { schema: 'SAPILUME_BUILD_RECEIPT_V3', environment: buildEnvironment(), inputDigest: 'inputs', outputs: outputReceipts(root) };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
    rmSync(join(root, relativePath));
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(root, relativePath), 'changed native bytes\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Darwin build receipt binds the performance-only resident reader without adding a non-Darwin product', () => {
  assertDarwinNativeOutput('performance-native', 'apps/core/performance/native/build/Release/resident_reader.node');
});

test('Darwin build receipt binds the published-leaf race fixture before allowing build reuse', () => {
  assertDarwinNativeOutput('published-leaf-race-fixture', 'packages/agent-connector-bridge/build/test-fixtures/publish-race.dylib');
});

test('build receipt refuses reuse when a required platform output is missing or changed', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-receipt-'));
  try {
    assert.ok(
      runtimeProducts.some(
        (product) =>
          product.kind === 'GRAPH' &&
          product.entries.includes(
            process.platform === 'darwin'
              ? 'apps/core/dist/adapters/sqlite/database-checkpoint'
              : 'apps/core/dist/adapters/sqlite/database-checkpoint-entry.js',
          ),
      ),
    );
    const protectedOutput = process.platform === 'win32' ? 'apps/core/dist/modules/source-evidence/worker/office-worker-entry.js' : 'apps/core/dist/main.js';
    if (process.platform === 'win32') {
      for (const windowsOutput of [
        'apps/core/dist/adapters/sqlite/database-backup-entry.js',
        'apps/core/dist/adapters/sqlite/database-checkpoint-entry.js',
        'packages/agent-connector-bridge/build/Release/windows_office_sandbox_launcher.exe',
      ]) {
        assert.ok(runtimeProducts.some((product) => product.kind === 'GRAPH' && product.entries.includes(windowsOutput)));
      }
    }
    writeRuntimeProducts(root);
    const receipt = {
      schema: 'SAPILUME_BUILD_RECEIPT_V3',
      environment: buildEnvironment(),
      inputDigest: 'inputs',
      outputs: outputReceipts(root),
    };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);

    const protectedPath = join(root, protectedOutput);
    rmSync(protectedPath);
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);

    writeFileSync(protectedPath, 'tampered\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build receipt binds UI chunks, Core dependencies and the complete executable generation without treating arbitrary dist files as runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-closure-'));
  try {
    writeRuntimeProducts(root);
    const uiChunk = join(root, 'apps/control-center/dist/assets/ui.js');
    mkdirSync(dirname(uiChunk), { recursive: true });
    writeFileSync(uiChunk, "import{ui}from'./ui-dependency.js';export{ui};\n");
    writeFileSync(join(dirname(uiChunk), 'ui-dependency.js'), 'export const ui=true;\n');
    writeFileSync(join(root, 'apps/control-center/dist/index.html'), '<script type="module" src="/assets/ui.js"></script>\n');
    writeFileSync(join(root, 'apps/core/dist/main.js'), "import './core-dependency.js';\n");
    writeFileSync(join(root, 'apps/core/dist/core-dependency.js'), 'export const core = true;\n');
    const unrelated = join(root, 'apps/core/dist/not-runtime.js');
    writeFileSync(unrelated, 'unrelated-v1\n');

    const receipt = {
      schema: 'SAPILUME_BUILD_RECEIPT_V3',
      environment: buildEnvironment(),
      inputDigest: 'inputs',
      outputs: outputReceipts(root),
    };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);

    writeFileSync(join(dirname(uiChunk), 'ui-dependency.js'), 'export const ui=false;\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(dirname(uiChunk), 'ui-dependency.js'), 'export const ui=true;\n');

    writeFileSync(join(root, 'apps/core/dist/core-dependency.js'), 'export const core=false;\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(root, 'apps/core/dist/core-dependency.js'), 'export const core = true;\n');

    writeFileSync(join(root, 'apps/core/dist/development-executable/core/main.mjs'), 'tampered generation main\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
    writeFileSync(join(root, 'apps/core/dist/development-executable/core/main.mjs'), 'built:apps/core/dist/development-executable/core/main.mjs\n');

    writeFileSync(unrelated, 'unrelated-v2\n');
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build receipt rejects missing or changed canonical worker source maps', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-maps-'));
  try {
    writeRuntimeProducts(root);
    const receipt = { schema: 'SAPILUME_BUILD_RECEIPT_V3', environment: buildEnvironment(), inputDigest: 'inputs', outputs: outputReceipts(root) };
    for (const map of [
      ...['quickjs-child-entry.blob', 'quickjs-child-entry.cjs', 'quickjs-child-entry.cjs.map', 'capability_exit.node'].map(
        (name) => `apps/core/dist/adapters/capability-runtime/${name}`,
      ),
      ...(process.platform === 'win32' ? ['apps/core/dist/modules/source-evidence/worker/office-worker-entry.js.map'] : []),
    ]) {
      const path = join(root, map);
      assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
      rmSync(path);
      assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
      writeFileSync(path, 'changed source map\n');
      assert.equal(canReuseReceipt(receipt, 'inputs', root), false);
      writeFileSync(path, `built:${map}\n`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build output closure parses executable JavaScript syntax without treating comments or strings as dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-js-closure-'));
  try {
    const entry = join(root, 'dist/main.mjs');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(
      entry,
      [
        "/** @type {import('./Expression.js').default} */",
        'const generated = \'await import("./generated-only.js")\';',
        "import{createRequire}from'node:module';",
        "import{value}from'./dependency.js';",
        "export{exported}from'./exported.js';",
        "const require=createRequire(import.meta.url);require('./required.cjs');",
        "const asset=new URL('./asset.json',import.meta.url);",
        "await import('./dynamic.js');",
        'export default [generated,value,asset];',
      ].join('\n'),
    );
    for (const [name, content] of [
      ['dependency.js', 'export const value=true;\n'],
      ['exported.js', 'export const exported=true;\n'],
      ['required.cjs', 'module.exports=true;\n'],
      ['asset.json', '{"asset":true}\n'],
      ['dynamic.js', 'export default true;\n'],
    ]) {
      writeFileSync(join(root, 'dist', name), content);
    }

    const [receipt] = outputClosureManifest(root, [{ product: 'syntax-aware-js', kind: 'GRAPH', entries: ['dist/main.mjs'] }]);
    assert.deepEqual(
      receipt.files.map(({ path }) => path),
      ['dist/asset.json', 'dist/dependency.js', 'dist/dynamic.js', 'dist/exported.js', 'dist/main.mjs', 'dist/required.cjs'],
    );
    rmSync(join(root, 'dist/dynamic.js'));
    assert.throws(
      () => outputClosureManifest(root, [{ product: 'syntax-aware-js', kind: 'GRAPH', entries: ['dist/main.mjs'] }]),
      /BUILD_RECEIPT_OUTPUT_DEPENDENCY_MISSING: dist\/main\.mjs -> \.\/dynamic\.js/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build output closure rejects syntactically invalid JavaScript', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-invalid-js-'));
  try {
    const entry = join(root, 'dist/main.js');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, 'import {\n');
    assert.throws(
      () => outputClosureManifest(root, [{ product: 'invalid-js', kind: 'GRAPH', entries: ['dist/main.js'] }]),
      /BUILD_RECEIPT_OUTPUT_SYNTAX_INVALID: dist\/main\.js: TS\d+/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build receipt invalidates identical output bytes across Node, ABI and platform changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-build-environment-'));
  try {
    writeRuntimeProducts(root);
    const receipt = { schema: 'SAPILUME_BUILD_RECEIPT_V3', inputDigest: 'inputs', environment: buildEnvironment(), outputs: outputReceipts(root) };
    assert.equal(canReuseReceipt(receipt, 'inputs', root), true);
    for (const key of Object.keys(receipt.environment)) {
      assert.equal(canReuseReceipt({ ...receipt, environment: { ...receipt.environment, [key]: 'different' } }, 'inputs', root), false, key);
    }
    assert.equal(canReuseReceipt({ ...receipt, schema: 'SAPILUME_BUILD_RECEIPT_V2' }, 'inputs', root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
