// 43 pure source/contract cases only. Synthetic cache/files are not native proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, win32 } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import {
  NATIVE_RECEIPT_SCHEMA,
  NATIVE_BINDING_HARNESS_PATHS,
  loadedNativeIdentity,
  validateNativeShape,
  validateNativeReceipt,
  validateAfterGateIdentity,
  assertHarnessCoverage,
  isWithin,
  hashFileSha256,
  FILE_HASH_SCRATCH_BYTES,
  createPerformanceNativeVerifier,
} from './core-chain-native-identity.mjs';
import { HARNESS_PATHS, segmentPlan, validateFinalIdentityManifest, unchangedProductionPath } from './benchmark-core-chain.mjs';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const runner = fs.readFileSync(new URL('./benchmark-core-chain.mjs', import.meta.url), 'utf8');
const helper = fs.readFileSync(new URL('./core-chain-native-identity.mjs', import.meta.url), 'utf8');
const fixture = fs.readFileSync(new URL('../apps/core/performance/core-chain-performance-fixture.ts', import.meta.url), 'utf8');
function fakeCache() {
  const packageRoot = join(resolve('synthetic-arm'), 'node_modules', '.pnpm', 'sqlite', 'node_modules', 'better-sqlite3'),
    path = join(packageRoot, 'prebuilds', 'darwin-arm64.node');
  const files = new Map([
    [join(packageRoot, 'package.json'), Buffer.from('synthetic package')],
    [join(packageRoot, 'lib', 'binding.js'), Buffer.from('synthetic binding')],
    [path, Buffer.from('synthetic native bytes')],
  ]);
  const req = () => assert.fail('pure test must not load any module');
  req.resolve = () => join(packageRoot, 'package.json');
  req.cache = { [path]: {} };
  const io = {
    hashFile: (p) => {
      assert(files.has(p), 'unknown synthetic file');
      return sha(files.get(p));
    },
    realpath: (p) => p,
  };
  return {
    req,
    io,
    files,
    packageRoot,
    path,
    native: {
      packageRoot,
      path,
      packageJsonHash: sha(files.get(join(packageRoot, 'package.json'))),
      bindingHash: sha(files.get(join(packageRoot, 'lib', 'binding.js'))),
      sha256: sha(files.get(path)),
    },
  };
}
function identities() {
  const f = fakeCache(),
    A = {
      root: resolve('synthetic-arm'),
      node: join(resolve('synthetic-arm'), 'node'),
      commit: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      lockHash: 'c'.repeat(64),
      nodeHash: 'd'.repeat(64),
      harnessHash: 'e'.repeat(64),
      artifactHash: '6'.repeat(64),
      buildReceiptHash: '7'.repeat(64),
      native: f.native,
    };
  const B = {
    ...A,
    root: resolve('synthetic-other'),
    node: join(resolve('synthetic-other'), 'node'),
    commit: 'f'.repeat(40),
    tree: '1'.repeat(40),
    lockHash: '2'.repeat(64),
    native: {
      ...f.native,
      packageRoot: f.native.packageRoot.replace(resolve('synthetic-arm'), resolve('synthetic-other')),
      path: f.native.path.replace(resolve('synthetic-arm'), resolve('synthetic-other')),
      sha256: '8'.repeat(64),
    },
  };
  const changed = ['patches/better-sqlite3@13.0.3.patch', 'pnpm-lock.yaml'],
    changedFiles = { A: Object.fromEntries(changed.map((x) => [x, '3'.repeat(64)])), B: Object.fromEntries(changed.map((x) => [x, '4'.repeat(64)])) };
  const retained = { p01: false, p02: false },
    actual = {
      A,
      B,
      changed,
      changedFiles,
      lockWithoutSqlitePatchHash: { A: '5'.repeat(64), B: '5'.repeat(64) },
      productionChanged: changed,
      retained,
      platform: { os: 'darwin', arch: 'arm64' },
    };
  const manifest = {
    schema: 'sapilume.core-chain-final-identity.v1',
    status: 'REVIEWED_READY',
    platform: actual.platform,
    gainRule: 'THREE_ROUND_P50_P95_FASTER_AND_POOLED_NEGATIVE_DIFFERENCE_CI',
    commonHarnessSha256: A.harnessHash,
    arms: { A, B },
    changedFiles,
    productionChanged: changed,
    retained,
  };
  return { actual, manifest: structuredClone(manifest) };
}
function receiptFixture() {
  const { actual } = identities(),
    identity = actual.A,
    part = { cell: 'S04', block: 0, segment: 'A1' };
  return {
    identity,
    part,
    receipt: {
      schema: NATIVE_RECEIPT_SCHEMA,
      stage: 'BEFORE_FIXTURE_SEED',
      loadedFrom: 'REAL_REQUIRE_CACHE',
      pid: 1234,
      root: identity.root,
      node: { path: identity.node, sha256: identity.nodeHash },
      native: structuredClone(identity.native),
      identity: structuredClone(identity),
      segment: part,
    },
  };
}

test('01 package-owned darwin-arm64.node is found without fragile better_sqlite basename', () => {
  const f = fakeCache();
  assert.deepEqual(loadedNativeIdentity(f.req, f.io), f.native);
});
test('02 missing actual module-cache native fails', () => {
  const f = fakeCache();
  f.req.cache = {};
  assert.throws(() => loadedNativeIdentity(f.req, f.io), /exactly one/);
});
test('03 two actual package-owned natives fail instead of picking first', () => {
  const f = fakeCache();
  f.req.cache[f.packageRoot + '/build/Release/better_sqlite3.node'] = {};
  assert.throws(() => loadedNativeIdentity(f.req, f.io), /exactly one/);
});
test('04 a sibling package prefix is not this package', () => {
  const f = fakeCache();
  f.req.cache = { [f.packageRoot + '-other/prebuilds/darwin-arm64.node']: {} };
  assert.throws(() => loadedNativeIdentity(f.req, f.io));
  assert.equal(isWithin(f.packageRoot, f.packageRoot + '-other/file'), false);
});
test('05 a cache entry resolving outside its package is rejected', () => {
  const f = fakeCache();
  f.io.realpath = (p) => (p === f.path ? '/foreign/native.node' : p);
  assert.throws(() => loadedNativeIdentity(f.req, f.io), /escaped/);
});
test('06 missing or extra native identity fields reject', () => {
  const f = fakeCache();
  for (const n of [null, { ...f.native, extra: 1 }, Object.fromEntries(Object.entries(f.native).filter(([k]) => k !== 'bindingHash'))])
    assert.throws(() => validateNativeShape(n));
});
test('07 invalid hashes and escaped relative paths reject', () => {
  const f = fakeCache();
  for (const n of [
    { ...f.native, sha256: 'bad' },
    { ...f.native, path: '/foreign/a.node' },
    { ...f.native, path: 'native.node' },
  ])
    assert.throws(() => validateNativeShape(n));
});
test('08 exact real-loaded receipt contract accepts synthetic fixture marked pure here', () => {
  const x = receiptFixture();
  assert.deepEqual(validateNativeReceipt(x.receipt, x.identity, x.part), { pid: 1234, nativeSha256: x.identity.native.sha256 });
});
test('09 absent receipt or expected identity cannot pass', () => {
  const x = receiptFixture();
  assert.throws(() => validateNativeReceipt(undefined, x.identity, x.part));
  assert.throws(() => validateNativeReceipt(x.receipt, undefined, x.part));
});
test('10 wrong loaded SHA fails even with correct expected manifest', () => {
  const x = receiptFixture();
  x.receipt.native.sha256 = '0'.repeat(64);
  assert.throws(() => validateNativeReceipt(x.receipt, x.identity, x.part));
});
test('11 root,node path and Node bytes are all bound', () => {
  for (const change of [(r) => (r.root = '/wrong'), (r) => (r.node.path = '/wrong/node'), (r) => (r.node.sha256 = '0'.repeat(64))]) {
    const x = receiptFixture();
    change(x.receipt);
    assert.throws(() => validateNativeReceipt(x.receipt, x.identity, x.part));
  }
});
test('12 cross-arm or cross-segment receipt rejects', () => {
  for (const change of [
    (r) => (r.identity.commit = '0'.repeat(40)),
    (r) => (r.segment = { cell: 'R02', block: 0, segment: 'A1' }),
    (r) => (r.segment = { cell: 'S04', block: 1, segment: 'A1' }),
  ]) {
    const x = receiptFixture();
    change(x.receipt);
    assert.throws(() => validateNativeReceipt(x.receipt, x.identity, x.part));
  }
});
test('13 wrong stage,source or missing pid rejects', () => {
  for (const change of [(r) => (r.stage = 'AFTER_WORK'), (r) => (r.loadedFrom = 'DISK_PATH_ONLY'), (r) => delete r.pid]) {
    const x = receiptFixture();
    change(x.receipt);
    assert.throws(() => validateNativeReceipt(x.receipt, x.identity, x.part));
  }
});
test('14 exact native path required even for same bytes', () => {
  const x = receiptFixture();
  x.receipt.native.path = x.receipt.native.packageRoot + '/other.node';
  assert.throws(() => validateNativeReceipt(x.receipt, x.identity, x.part));
});
test('15 17stage native recompile changing bytes cannot update expectation silently', () => {
  const { actual } = identities(),
    after = structuredClone(actual.B);
  after.native.sha256 = '9'.repeat(64);
  assert.throws(() => validateAfterGateIdentity(actual.B, after), /changed during/);
});
test('16 changed post17 artifact,source,lock or Node rejects', () => {
  for (const field of ['artifactHash', 'tree', 'lockHash', 'nodeHash']) {
    const { actual } = identities(),
      after = structuredClone(actual.B);
    after[field] = '9'.repeat(field === 'tree' ? 40 : 64);
    assert.throws(() => validateAfterGateIdentity(actual.B, after));
  }
});
test('17 receipt envelope may refresh only with all immutable fields identical', () => {
  const { actual } = identities(),
    after = { ...actual.B, buildReceiptHash: '9'.repeat(64) };
  assert.deepEqual(validateAfterGateIdentity(actual.B, after), {
    previousBuildReceiptHash: actual.B.buildReceiptHash,
    buildReceiptHash: after.buildReceiptHash,
  });
});
test('18 every newly shared helper is required in HARNESS_PATHS', () => {
  assertHarnessCoverage(HARNESS_PATHS);
  for (const file of NATIVE_BINDING_HARNESS_PATHS) assert.throws(() => assertHarnessCoverage(HARNESS_PATHS.filter((p) => p !== file)));
  assert.throws(() => assertHarnessCoverage([...HARNESS_PATHS, HARNESS_PATHS[0]]));
});
test('19 final136/566 denominators and original17 guard remain', () => {
  assert.equal(segmentPlan('baseline').length, 136);
  assert.equal(segmentPlan('final').length, 566);
  assert(runner.includes('{ total: 17, pass: 17, red: 0, blocked: 0 }'));
  assert(runner.includes("'merge-base', '--is-ancestor', A.commit, B.commit"));
});
test('20 final external manifest binds precise native/root/Node/artifacts', () => {
  const x = identities();
  validateFinalIdentityManifest(x.manifest, x.actual);
  for (const mutate of [
    (m) => delete m.arms.A.native,
    (m) => (m.arms.B.native.sha256 = '0'.repeat(64)),
    (m) => (m.arms.B.root = '/wrong'),
    (m) => (m.arms.B.artifactHash = '0'.repeat(64)),
  ]) {
    const y = identities();
    mutate(y.manifest);
    assert.throws(() => validateFinalIdentityManifest(y.manifest, y.actual));
  }
});
test('21 unrelated lock or missing reviewed changed bytes reject', () => {
  const x = identities();
  x.actual.lockWithoutSqlitePatchHash.B = '0'.repeat(64);
  assert.throws(() => validateFinalIdentityManifest(x.manifest, x.actual));
  const y = identities();
  delete y.manifest.changedFiles.A['pnpm-lock.yaml'];
  assert.throws(() => validateFinalIdentityManifest(y.manifest, y.actual));
});
test('22 all runner scopes require receipt before segment may enter comparisons', () => {
  assert(runner.includes("SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY: '1'"));
  assert(runner.indexOf('validateNativeReceipt(nativeReceipt, arm, part);') < runner.indexOf('completed.push(record);'));
  assert(runner.includes("output + '.native.json'"));
  assert(!helper.includes('new Database'));
  assert(!helper.includes(':memory:'));
});
test('23 canonical identity hook is after real open and before seed without moving cold interval', () => {
  const open = fixture.indexOf("const seed = openDatabase(join(dataDir, 'sapilume.db'), 1000);"),
    verify = fixture.indexOf('verifyPerformanceNativeBeforeSeed();'),
    migrate = fixture.indexOf('runMigrations(seed, defaultMigrationsDir);'),
    start = fixture.indexOf('const startupStart = performance.now();');
  assert(open > 0 && verify > open && migrate > verify && start > migrate);
  assert(fixture.slice(open, verify).includes('try {'));
  assert(fixture.includes('const startupMs = performance.now() - startupStart;'));
  assert.match(
    helper,
    new RegExp(
      /if\s*\(required\s*===\s*undefined\s*&&\s*encoded\s*===\s*undefined\)\s*\{/.source +
        /\s*assert\.equal\(saved,\s*null,\s*'runner identity disappeared'\);\s*return null;\s*\}/.source,
    ),
  );
  assert.match(helper, /assert\.equal\(required,\s*'1',\s*'benchmark native identity must be explicitly required'\);/);
});
test('24 statistics,arrival,samples and warmups are not modified by native binding', () => {
  // Frozen v108 function hashes; no out-of-repository runtime dependency.
  const expected = {
    segmentPlan: '541fe8a212f98d3db47db87d2232447fd4cb2ce5a562ecf8bc37e298888e933f',
    nearestRank: '434c0501d3ad5613a9fe9901c1fbc281290d1bf7c221641ced7d142c877f4326',
    distribution: 'e9d870fec394bcf38a8fdc4d0617aa3cd0bfa9323fc320dddab1beec4319b2f5',
    pairedBootstrap: 'a767cde516e8a3f6e5936142351164d01ec0eabd26b491b6b131dad38aa77110',
    nonRegression: '157484ede4ce1f80c203f0376a10c75e49d479b8273e39d7c86937ef4bd0d094',
    compareSegments: '01636276b7b3ddd37d016c7807b53109e2d3c5cf82712d6861daac255ded083d',
  };
  for (const name of ['segmentPlan', 'nearestRank', 'distribution', 'pairedBootstrap', 'nonRegression', 'compareSegments']) {
    const re = new RegExp('export function ' + name + '\\([^\\n]*\\)[\\s\\S]*?\\n}\\n');
    assert(runner.match(re));
    assert.equal(sha(runner.match(re)[0]), expected[name]);
  }
  for (const env of ['SAPILUME_PERF_WARMUPS: String(part.warmups)', 'SAPILUME_PERF_SAMPLES: String(part.samples)']) assert(runner.includes(env));
});

// Actual helper control flow with explicit synthetic filesystem; no addon load.
function fakeVerifier(overrides = {}) {
  const f = fakeCache(),
    identity = identities().actual.A,
    files = f.files;
  files.set(identity.node, Buffer.from('synthetic Node bytes'));
  identity.nodeHash = sha(files.get(identity.node));
  const counts = { hashes: [], opens: 0, reads: 0, closes: 0, writes: 0, roots: 0, realpaths: 0 };
  let cursor = 0,
    active;
  const io = {
    open: (p) => {
      counts.opens++;
      active = p;
      cursor = 0;
      assert(files.has(p));
      return 7;
    },
    read: (_fd, target, offset, length) => {
      counts.reads++;
      const source = files.get(active),
        n = Math.min(length, source.length - cursor);
      source.copy(target, offset, cursor, cursor + n);
      cursor += n;
      return n;
    },
    close: () => {
      counts.closes++;
    },
  };
  const env = {
    SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY: '1',
    SAPILUME_PERF_IDENTITY: JSON.stringify(identity),
    SAPILUME_PERF_OUTPUT: join(resolve('synthetic-output'), 'segment.json'),
    SAPILUME_PERF_CELL: 'L03',
    SAPILUME_PERF_SEGMENT: 'B1',
    SAPILUME_PERF_BLOCK: '0',
  };
  const deps = {
    env,
    pid: 1234,
    execPath: identity.node,
    getRoot: () => {
      counts.roots++;
      return identity.root;
    },
    requireFrom: () => f.req,
    realpath: (p) => {
      counts.realpaths++;
      return p;
    },
    hashFile: (p) => {
      counts.hashes.push(p);
      return hashFileSha256(p, io);
    },
    write: () => {
      counts.writes++;
    },
    ...overrides,
  };
  return { f, identity, env, counts, deps, verify: createPerformanceNativeVerifier(deps) };
}
function hashIO(bytes, { chunks = [], readError, closeError, openError } = {}) {
  let position = 0,
    index = 0;
  const calls = { open: 0, read: 0, close: 0, largest: 0 };
  return {
    calls,
    io: {
      open: () => {
        calls.open++;
        if (openError) throw openError;
        return 5;
      },
      read: (_fd, target, offset, length) => {
        calls.read++;
        calls.largest = Math.max(calls.largest, target.length);
        if (readError) throw readError;
        const n = Math.min(chunks[index++] ?? length, bytes.length - position);
        bytes.copy(target, offset, position, position + n);
        position += n;
        return n;
      },
      close: () => {
        calls.close++;
        if (closeError) throw closeError;
      },
    },
  };
}
test('25 streaming hash handles repeated short reads with fixed64KiB scratch', () => {
  const bytes = Buffer.from('short-read-hash-contract'),
    x = hashIO(bytes, { chunks: [1, 2, 1, 3] });
  assert.equal(hashFileSha256('synthetic', x.io), sha(bytes));
  assert.equal(x.calls.close, 1);
  assert.equal(x.calls.largest, 65536);
  assert(x.calls.read > 2);
});
test('26 open failure preserves object and never closes nonexistent descriptor', () => {
  const error = new Error('open'),
    x = hashIO(Buffer.alloc(0), { openError: error });
  assert.throws(
    () => hashFileSha256('synthetic', x.io),
    (e) => e === error,
  );
  assert.equal(x.calls.close, 0);
});
test('27 read failure closes exactlyonce and preserves original object', () => {
  const error = new Error('read'),
    x = hashIO(Buffer.from('x'), { readError: error });
  assert.throws(
    () => hashFileSha256('synthetic', x.io),
    (e) => e === error,
  );
  assert.equal(x.calls.close, 1);
});
test('28 close failure rejects completed hash preserving original object', () => {
  const error = new Error('close'),
    x = hashIO(Buffer.from('x'), { closeError: error });
  assert.throws(
    () => hashFileSha256('synthetic', x.io),
    (e) => e === error,
  );
  assert.equal(x.calls.close, 1);
});
test('29 simultaneous read and close failures retain both original objects', () => {
  const first = new Error('read'),
    second = new Error('close'),
    x = hashIO(Buffer.from('x'), { readError: first, closeError: second });
  assert.throws(
    () => hashFileSha256('synthetic', x.io),
    (e) => e instanceof AggregateError && e.errors[0] === first && e.errors[1] === second,
  );
});
test('30 invalid read count rejects and closes rather than claiming hash', () => {
  const x = hashIO(Buffer.from('x'));
  x.io.read = () => 65537;
  assert.throws(() => hashFileSha256('synthetic', x.io), /invalid file read/);
  assert.equal(x.calls.close, 1);
});
test('31 repeated fixtures hash4 files once Nodeonce and no repeated read/hash/write', () => {
  const x = fakeVerifier(),
    first = x.verify(),
    snapshot = structuredClone(x.counts);
  assert.equal(snapshot.hashes.length, 4);
  assert.equal(snapshot.hashes.filter((p) => p === x.identity.node).length, 1);
  assert.equal(snapshot.opens, 4);
  assert.equal(snapshot.closes, 4);
  assert.equal(snapshot.writes, 1);
  assert.equal(snapshot.reads, 8);
  assert.equal(x.verify(), first);
  assert.equal(x.verify(), first);
  assert.deepEqual(x.counts, snapshot);
});
test('32 failed hash never caches successful validation', () => {
  const x = fakeVerifier(),
    error = new Error('hash');
  let attempts = 0;
  const verify = createPerformanceNativeVerifier({
    ...x.deps,
    hashFile: (p) => {
      attempts++;
      if (attempts === 1) throw error;
      return x.deps.hashFile(p);
    },
  });
  assert.throws(verify, (e) => e === error);
  verify();
  assert.equal(attempts, 5);
  assert.equal(x.counts.writes, 1);
});
test('33 failed exclusive receipt write never caches successful validation', () => {
  const x = fakeVerifier(),
    error = new Error('write');
  let writes = 0;
  const verify = createPerformanceNativeVerifier({
    ...x.deps,
    write: () => {
      if (++writes === 1) throw error;
    },
  });
  assert.throws(verify, (e) => e === error);
  verify();
  assert.equal(writes, 2);
  assert.equal(x.counts.hashes.length, 8);
});
test('34 extra or replaced loaded native path rejects without new filesystem reads', () => {
  for (const replace of [false, true]) {
    const x = fakeVerifier();
    x.verify();
    const before = structuredClone(x.counts);
    if (replace) delete x.f.req.cache[x.f.path];
    x.f.req.cache[join(x.f.packageRoot, 'other.node')] = {};
    assert.throws(x.verify);
    assert.deepEqual(x.counts, before);
  }
});
test('35 module object and cache object replacement reject without rehash', () => {
  for (const replace of [false, true]) {
    const x = fakeVerifier();
    x.verify();
    const before = structuredClone(x.counts);
    if (replace) x.f.req.cache = { ...x.f.req.cache };
    else x.f.req.cache[x.f.path] = {};
    assert.throws(x.verify);
    assert.deepEqual(x.counts, before);
  }
});
test('36 changed expected arm/root/output/cell/segment/block rejects inprocess', () => {
  for (const key of ['SAPILUME_PERF_IDENTITY', 'SAPILUME_PERF_OUTPUT', 'SAPILUME_PERF_CELL', 'SAPILUME_PERF_SEGMENT', 'SAPILUME_PERF_BLOCK']) {
    const x = fakeVerifier();
    x.verify();
    const before = structuredClone(x.counts);
    x.env[key] =
      key === 'SAPILUME_PERF_IDENTITY'
        ? JSON.stringify({ ...x.identity, root: resolve('wrong-root') })
        : key === 'SAPILUME_PERF_BLOCK'
          ? '1'
          : x.env[key] + 'changed';
    assert.throws(x.verify);
    assert.deepEqual(x.counts, before);
  }
});
test('37 either required or expected missing rejects partial runner identity', () => {
  for (const key of ['SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY', 'SAPILUME_PERF_IDENTITY']) {
    const x = fakeVerifier();
    delete x.env[key];
    assert.throws(x.verify);
    assert.equal(x.counts.hashes.length, 0);
  }
});
test('38 ordinary old observer env skips only before any verified runner fixture', () => {
  const x = fakeVerifier();
  delete x.env.SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY;
  delete x.env.SAPILUME_PERF_IDENTITY;
  assert.equal(x.verify(), null);
  assert.equal(x.counts.hashes.length, 0);
  const y = fakeVerifier();
  y.verify();
  delete y.env.SAPILUME_PERF_REQUIRE_NATIVE_IDENTITY;
  delete y.env.SAPILUME_PERF_IDENTITY;
  assert.throws(y.verify, /disappeared/);
});
test('39 all new runtime hashing is fixed scratch, no whole Node or native read', () => {
  assert.equal(FILE_HASH_SCRATCH_BYTES, 65536);
  assert(!helper.includes('readFileSync(execPath'));
  assert(!helper.includes('readFileSync(process.execPath'));
  assert(!helper.includes('readFileSync(path)'));
  assert(runner.includes('nodeHash: hashFileSha256(node)'));
});
test('40 only four new measurement paths extend original production-neutral rule', () => {
  for (const file of [
    'apps/core/performance/core-chain-performance-fixture.ts',
    'scripts/core-chain-native-identity.mjs',
    'scripts/core-chain-native-identity.d.mts',
    'scripts/core-chain-native-identity.test.mjs',
  ])
    assert.equal(unchangedProductionPath(file), true);
  for (const file of [
    'scripts/node-toolchain-runtime.mjs',
    'scripts/build-with-receipt.mjs',
    'scripts/run-locked-pnpm.mjs',
    'scripts/process-platform-contract.mjs',
    'apps/core/src/adapters/sqlite/database.ts',
    'pnpm-lock.yaml',
  ])
    assert.equal(unchangedProductionPath(file), false);
});
test('41 actual seed catch/finally retains primary and close failure identity', () => {
  const start = fixture.indexOf('    } catch (error) {\n      seedError = { value: error };'),
    end = fixture.indexOf('    const credentials', start);
  assert(start > 0 && end > start);
  const suffix = fixture.slice(start, end);
  const invoke = new Function(
    'work',
    'seed',
    stripTypeScriptTypes('let seedError: { value: unknown } | undefined;\ntry { work();\n' + suffix, { mode: 'strip' }),
  );
  const a = new Error('identity'),
    b = new Error('close');
  let closes = 0;
  assert.throws(
    () =>
      invoke(
        () => {
          throw a;
        },
        {
          close() {
            closes++;
            throw b;
          },
        },
      ),
    (e) => e instanceof AggregateError && e.errors[0] === a && e.errors[1] === b,
  );
  assert.equal(closes, 1);
  assert.throws(
    () =>
      invoke(
        () => {
          throw a;
        },
        { close() {} },
      ),
    (e) => e === a,
  );
});
test('42 actual fixture setup cleanup removes temp root despite started.close failure', async () => {
  const start = fixture.indexOf('  } catch (error) {\n    const errors: unknown[] = [error];'),
    end = fixture.indexOf('\n}\n\nexport type PerformanceCore', start);
  assert(start > 0 && end > start);
  const suffix = fixture.slice(start, end);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const invoke = new AsyncFunction('work', 'started', 'rmSync', 'dataDir', stripTypeScriptTypes('try { await work();\n' + suffix, { mode: 'strip' }));
  const a = new Error('setup'),
    b = new Error('close'),
    c = new Error('remove');
  let removed = 0;
  await assert.rejects(
    invoke(
      async () => {
        throw a;
      },
      {
        async close() {
          throw b;
        },
      },
      () => {
        removed++;
        throw c;
      },
      'synthetic',
    ),
    (e) => e instanceof AggregateError && e.errors[0] === a && e.errors[1] === b && e.errors[2] === c,
  );
  assert.equal(removed, 1);
});
test('43 path containment source also applies to Windows drive/UNC syntax without native claim', () => {
  const source = isWithin.toString();
  const match = source.match(/^function isWithin\(\s*root,\s*file\s*\)\s*\{([\s\S]*)\}$/);
  assert(match, 'extract the complete actual containment function body');
  const text = match[1];
  const check = new Function('root', 'file', 'relative', 'isAbsolute', text);
  const within = (root, file) => check(root, file, win32.relative, win32.isAbsolute);
  assert(within('C:\\arm', 'C:\\arm\\node_modules\\native.node'));
  assert(!within('C:\\arm', 'C:\\arm-other\\native.node'));
  assert(!within('C:\\arm', 'D:\\arm\\native.node'));
  assert(within('\\\\host\\share\\arm', '\\\\host\\share\\arm\\native.node'));
  assert(!within('\\\\host\\share\\arm', '\\\\other\\share\\arm\\native.node'));
});
