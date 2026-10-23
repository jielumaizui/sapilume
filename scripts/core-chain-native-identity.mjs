// Benchmark identity only: no database creation, native loading, or timing probes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
export const NATIVE_RECEIPT_SCHEMA = 'sapilume.core-chain-loaded-native.v1';
export const NATIVE_BINDING_HARNESS_PATHS = Object.freeze([
  'scripts/core-chain-native-identity.mjs',
  'scripts/core-chain-native-identity.d.mts',
  'scripts/core-chain-native-identity.test.mjs',
  'scripts/node-toolchain-contract.mjs',
  'scripts/node-toolchain-runtime.mjs',
  'scripts/process-platform-contract.mjs',
  'scripts/p2-windows-agent-inventory.mjs',
  'scripts/build-output-closure.mjs',
  'scripts/package-manager-command.mjs',
  'scripts/typescript-syntax.mjs',
  'apps/core/src/test-support/core-start-fixture.ts',
  'apps/core/src/test-support/isolated-agent-probes.mjs',
  'apps/core/src/test-support/conversation-history-fixture.ts',
]);
export const FILE_HASH_SCRATCH_BYTES = 65536;
// Fixed scratch, short reads and both primary/close failures are preserved.
export function hashFileSha256(file, { open = openSync, read = readSync, close = closeSync, scratch = Buffer.allocUnsafe(FILE_HASH_SCRATCH_BYTES) } = {}) {
  assert(Buffer.isBuffer(scratch) && scratch.length === FILE_HASH_SCRATCH_BYTES, 'fixed hash scratch required');
  const hash = createHash('sha256'),
    fd = open(file, 'r');
  let value, primary;
  try {
    for (;;) {
      const n = read(fd, scratch, 0, scratch.length, null);
      assert(Number.isSafeInteger(n) && n >= 0 && n <= scratch.length, 'invalid file read count');
      if (n === 0) break;
      hash.update(scratch.subarray(0, n));
    }
    value = hash.digest('hex');
  } catch (error) {
    primary = { error };
  }
  try {
    close(fd);
  } catch (error) {
    if (primary) throw new AggregateError([primary.error, error], 'Identity hash and close failed');
    throw error;
  }
  if (primary) throw primary.error;
  return value;
}
export function isWithin(root, file) {
  const rel = relative(root, file);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\');
}
export function validateNativeShape(native) {
  assert(native && typeof native === 'object', 'native identity required');
  assert.deepEqual(Object.keys(native).sort(), ['bindingHash', 'packageJsonHash', 'packageRoot', 'path', 'sha256']);
  for (const key of ['bindingHash', 'packageJsonHash', 'sha256']) assert.match(native[key], /^[a-f0-9]{64}$/);
  assert(isAbsolute(native.packageRoot));
  assert(isAbsolute(native.path));
  assert(isWithin(native.packageRoot, native.path));
  assert(native.path.endsWith('.node'));
}
export function assertHarnessCoverage(paths) {
  assert.equal(new Set(paths).size, paths.length, 'duplicate harness input');
  for (const path of NATIVE_BINDING_HARNESS_PATHS) assert(paths.includes(path), 'missing common harness dependency: ' + path);
}
export function inspectSqliteFiles(root) {
  assert.equal(realpathSync(root), root);
  const req = createRequire(join(root, 'apps/core/package.json'));
  const packageFile = realpathSync(req.resolve('better-sqlite3/package.json')),
    packageRoot = dirname(packageFile);
  assert(isWithin(root, packageRoot), 'SQLite package must belong to arm root');
  const metadata = JSON.parse(readFileSync(packageFile, 'utf8'));
  assert.equal(metadata.name, 'better-sqlite3');
  assert.equal(metadata.version, '13.0.3');
  // Use the package's own path selector. Its getPrebuildPath performs no addon load.
  // Missing prebuild is a failed prerequisite, never a guessed fallback path.
  const bindingFile = join(packageRoot, 'lib/binding.js'),
    binding = req(bindingFile);
  const selected = binding.getPrebuildPath();
  assert.equal(typeof selected, 'string', 'actual SQLite prebuild must exist');
  const path = realpathSync(selected),
    native = { packageRoot, packageJsonHash: hashFileSha256(packageFile), bindingHash: hashFileSha256(bindingFile), path, sha256: hashFileSha256(path) };
  validateNativeShape(native);
  return native;
}
// Dependency injection is for pure contract tests only. Runtime caller supplies
// the real createRequire, module cache, filesystem and Node process unchanged.
export function loadedNativeState(req, { cache = req.cache, realpath = realpathSync } = {}) {
  const packageFile = realpath(req.resolve('better-sqlite3/package.json')),
    packageRoot = dirname(packageFile);
  const state = { packageFile, packageRoot, cache };
  return { ...state, ...assertLoadedNativeState(state) };
}
function assertLoadedNativeState({ packageRoot, cache, cachePath, module }) {
  const files = Object.keys(cache).filter((file) => file.endsWith('.node') && isWithin(packageRoot, file));
  assert.equal(files.length, 1, 'exactly one actually loaded package-owned SQLite native required');
  const path = files[0];
  assert(cache[path] && typeof cache[path] === 'object', 'loaded native cache module required');
  if (cachePath !== undefined) {
    assert.equal(path, cachePath, 'loaded SQLite path changed');
    assert.equal(cache[path], module, 'loaded SQLite module object changed');
  }
  return { cachePath: path, module: cache[path] };
}
export function loadedNativeIdentity(req, { cache = req.cache, hashFile = hashFileSha256, realpath = realpathSync } = {}) {
  const state = loadedNativeState(req, { cache, realpath }),
    path = realpath(state.cachePath);
  assert(isWithin(state.packageRoot, path), 'loaded native escaped package root');
  const native = {
    packageRoot: state.packageRoot,
    packageJsonHash: hashFile(state.packageFile),
    bindingHash: hashFile(join(state.packageRoot, 'lib/binding.js')),
    path,
    sha256: hashFile(path),
  };
  validateNativeShape(native);
  return native;
}
export function validateNativeReceipt(receipt, identity, part) {
  assert(identity && typeof identity === 'object', 'expected benchmark identity required');
  validateNativeShape(identity.native);
  assert.equal(receipt?.schema, NATIVE_RECEIPT_SCHEMA);
  assert.equal(receipt.stage, 'BEFORE_FIXTURE_SEED');
  assert.equal(receipt.loadedFrom, 'REAL_REQUIRE_CACHE');
  assert(Number.isSafeInteger(receipt.pid) && receipt.pid > 1);
  assert.deepEqual(receipt.identity, identity, 'native receipt exact arm identity');
  assert.equal(receipt.root, identity.root);
  assert.deepEqual(receipt.node, { path: identity.node, sha256: identity.nodeHash });
  validateNativeShape(receipt.native);
  assert.deepEqual(receipt.native, identity.native, 'actual loaded native differs from frozen arm');
  assert.deepEqual(receipt.segment, { cell: part.cell, block: part.block, segment: part.segment });
  return { pid: receipt.pid, nativeSha256: receipt.native.sha256 };
}
export function validateAfterGateIdentity(before, after) {
  const { buildReceiptHash: previousBuildReceiptHash, ...expected } = before;
  const { buildReceiptHash, ...actual } = after;
  assert.deepEqual(actual, expected, 'Candidate source/native/artifacts changed during complete root gate');
  return { previousBuildReceiptHash, buildReceiptHash };
}
// One verifier per actual process. Injection is solely for pure failure tests;
// the exported runtime instance below uses unmodified Node/filesystem/cache.
export function createPerformanceNativeVerifier({
  env = process.env,
  pid = process.pid,
  execPath = process.execPath,
  getRoot = () => realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..')),
  requireFrom = createRequire,
  realpath = realpathSync,
  hashFile = hashFileSha256,
  write = writeFileSync,
} = {}) {
  let saved = null;
  return function verify() {
    const required = env.SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY,
      encoded = env.SAPILUME_PERF_IDENTITY;
    if (required === undefined && encoded === undefined) {
      assert.equal(saved, null, 'runner identity disappeared');
      return null;
    }
    assert.equal(required, '1', 'benchmark native identity must be explicitly required');
    assert(encoded, 'benchmark identity missing');
    const output = env.SAPILUME_PERF_OUTPUT,
      cell = env.SAPILUME_PERF_CELL,
      segment = env.SAPILUME_PERF_SEGMENT,
      rawBlock = env.SAPILUME_PERF_BLOCK;
    assert(output && isAbsolute(output), 'native receipt output required');
    assert(typeof rawBlock === 'string' && /^\d+$/.test(rawBlock), 'native block required');
    const block = Number(rawBlock);
    assert(cell && segment && Number.isSafeInteger(block) && block >= 0, 'native segment identity required');
    if (saved) {
      assert.equal(encoded, saved.encoded, 'arm identity changed within process');
      assert.equal(output, saved.output);
      assert.equal(cell, saved.receipt.segment.cell);
      assert.equal(segment, saved.receipt.segment.segment);
      assert.equal(block, saved.receipt.segment.block);
      assert.equal(saved.req.cache, saved.loaded.cache, 'module cache object changed');
      assertLoadedNativeState(saved.loaded);
      return saved.receipt;
    }
    const identity = JSON.parse(encoded),
      root = getRoot(),
      nodePath = realpath(execPath);
    assert.equal(identity.root, root);
    assert.equal(nodePath, identity.node);
    validateNativeShape(identity.native);
    assert(isWithin(root, identity.native.packageRoot));
    const nodeHash = hashFile(nodePath);
    assert.equal(nodeHash, identity.nodeHash);
    const req = requireFrom(join(root, 'apps/core/package.json')),
      loaded = loadedNativeState(req, { realpath });
    const native = loadedNativeIdentity(req, { realpath, hashFile });
    assert.deepEqual(native, identity.native, 'wrong SQLite loaded before benchmark business');
    const receipt = {
      schema: NATIVE_RECEIPT_SCHEMA,
      stage: 'BEFORE_FIXTURE_SEED',
      loadedFrom: 'REAL_REQUIRE_CACHE',
      pid,
      root,
      node: { path: nodePath, sha256: nodeHash },
      identity,
      native,
      segment: { cell, block, segment },
    };
    validateNativeReceipt(receipt, identity, { cell, block, segment });
    write(output + '.native.json', JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    // No successful state is cached before the exclusive receipt write succeeds.
    saved = { encoded, output, receipt, loaded, req };
    return receipt;
  };
}
export const verifyPerformanceNativeBeforeSeed = createPerformanceNativeVerifier();
