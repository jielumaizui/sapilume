import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createBenchmarkProcessOwner,
  errorRecord,
  persistBenchmarkFailure,
  persistRetiredResult,
  persistUnknownRetirement,
  processResultError,
  reportBenchmarkError,
  watchBenchmarkOwner,
} from './core-chain-process-lifecycle.mjs';

const successful = () => ({ status: 0, signal: null, stdout: 'out', stderr: 'err' });
function fixture() {
  const proc = new EventEmitter();
  Object.assign(proc, { ppid: 12345, env: { SAPILUME_BENCHMARK_OWNER_PID: '12345' }, exitCode: undefined });
  let alive = true,
    callback,
    cleared = 0,
    inspections = 0;
  proc.kill = (pid, signal) => {
    assert.equal(pid, 12345);
    assert.equal(signal, 0);
    inspections++;
    if (!alive) throw Object.assign(new Error('owner absent'), { code: 'ESRCH' });
  };
  const options = {
    process: proc,
    setInterval(fn, ms) {
      assert.equal(ms, 200);
      callback = fn;
      return { unref() {} };
    },
    clearInterval() {
      cleared++;
    },
  };
  return {
    proc,
    options,
    poll() {
      callback();
    },
    die() {
      alive = false;
    },
    get cleared() {
      return cleared;
    },
    get inspections() {
      return inspections;
    },
  };
}
function writer(failures = new Map()) {
  const calls = [];
  return {
    calls,
    write(file, body, options) {
      calls.push({ file, body, options });
      if (failures.has(file)) throw failures.get(file);
    },
  };
}
const output = 'synthetic-output';
const launchOptions = { cwd: 'synthetic-root', env: {}, timeout: 1000, output };
const readReceipt = (writes) => JSON.parse(writes.calls.find((x) => x.file.endsWith('.process.json')).body);
const exactError = (expected) => (actual) => actual === expected;

test('normal returned owner writes both records with confirmed absence but no fabricated process-start claim', () => {
  const w = writer();
  const receipt = persistRetiredResult(output, successful(), { writeFile: w.write });
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[0].body, 'out\nerr');
  assert(w.calls.every((x) => x.options.flag === 'wx'));
  assert.equal(receipt.retirement, 'CONFIRMED');
  assert.equal(receipt.activeAfterCleanup, 0);
  assert.equal(receipt.processStarted, 'NOT_REPORTED_BY_CANONICAL_OWNER');
});
test('nonzero segment remains available to the original validator', () => {
  const w = writer();
  assert.equal(persistRetiredResult(output, { ...successful(), status: 1 }, { segment: true, writeFile: w.write }).exitCode, 1);
});
test('nonzero preparation, root gate and build fail after both writes', () => {
  const w = writer();
  assert.throws(() => persistRetiredResult(output, { ...successful(), status: 1 }, { writeFile: w.write }), { code: 'COMMAND_EXIT' });
  assert.equal(w.calls.length, 2);
});
test('original owner-returned error identity is retained', () => {
  const error = new Error('original');
  const w = writer();
  assert.throws(() => persistRetiredResult(output, { ...successful(), error }, { segment: true, writeFile: w.write }), exactError(error));
  assert.equal(w.calls.length, 2);
});
test('signal fails even for a segment', () => {
  const w = writer();
  assert.throws(() => persistRetiredResult(output, { ...successful(), status: null, signal: 'SIGTERM' }, { segment: true, writeFile: w.write }), {
    code: 'COMMAND_SIGNAL',
  });
  assert.equal(w.calls.length, 2);
});
test('missing or invalid exit status cannot pass via segment mode', () => {
  for (const status of [null, undefined, NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(processResultError({ ...successful(), status }, true).code, 'COMMAND_STATUS');
});
test('log error does not suppress process receipt', () => {
  const error = new Error('log');
  const w = writer(new Map([[output + '.log', error]]));
  assert.throws(() => persistRetiredResult(output, successful(), { writeFile: w.write }), exactError(error));
  assert.equal(w.calls.length, 2);
});
test('process receipt error preserves already attempted log', () => {
  const error = new Error('receipt');
  const w = writer(new Map([[output + '.process.json', error]]));
  assert.throws(() => persistRetiredResult(output, successful(), { writeFile: w.write }), exactError(error));
  assert.equal(w.calls.length, 2);
});
test('original process failure and both write errors survive in order', () => {
  const primary = new Error('child'),
    log = new Error('log'),
    receipt = new Error('receipt');
  const w = writer(
    new Map([
      [output + '.log', log],
      [output + '.process.json', receipt],
    ]),
  );
  assert.throws(
    () => persistRetiredResult(output, { ...successful(), error: primary }, { writeFile: w.write }),
    (e) => {
      assert(e instanceof AggregateError);
      assert.deepEqual(e.errors, [primary, log, receipt]);
      return true;
    },
  );
  assert.equal(w.calls.length, 2);
});
test('parent stop after owner return fails while preserving successful retirement evidence', () => {
  const error = new Error('parent stopped'),
    w = writer();
  assert.throws(() => persistRetiredResult(output, successful(), { boundaryError: error, writeFile: w.write }), exactError(error));
  assert.equal(readReceipt(w).cleanupStatus, 'PASS');
  assert.equal(readReceipt(w).boundaryError.message, error.message);
});
test('timeout is a failed command with exact original error', () => {
  const error = Object.assign(new Error('deadline'), { code: 'ETIMEDOUT' }),
    w = writer();
  assert.throws(() => persistRetiredResult(output, { ...successful(), error }, { writeFile: w.write }), exactError(error));
  assert.equal(readReceipt(w).timedOut, true);
});
test('owner throw records only UNKNOWN, never a retired or successful process', () => {
  const error = new Error('cleanup unproven'),
    w = writer();
  assert.throws(() => persistUnknownRetirement(output, error, w.write), exactError(error));
  assert.equal(w.calls.length, 1);
  assert.equal(readReceipt(w).cleanupStatus, 'UNKNOWN');
  assert.equal(readReceipt(w).activeAfterCleanup, null);
});
test('UNKNOWN receipt failure retains owner exception', () => {
  const primary = new Error('owner'),
    writeError = new Error('write'),
    w = writer(new Map([[output + '.process.json', writeError]]));
  assert.throws(
    () => persistUnknownRetirement(output, primary, w.write),
    (e) => {
      assert.deepEqual(e.errors, [primary, writeError]);
      return true;
    },
  );
});
test('failure record serializes aggregate child and write errors', () => {
  const primary = new AggregateError([new Error('child'), new Error('write')], 'both');
  let record;
  persistBenchmarkFailure(
    (name, value) => {
      assert.equal(name, 'failure.json');
      record = value;
    },
    { plannedSegments: 566 },
    primary,
  );
  assert.equal(record.status, 'FAILED');
  assert.equal(record.plannedSegments, 566);
  assert.equal(record.failure, 'both');
  assert.deepEqual(
    record.failureDetail.errors.map((x) => x.message),
    ['child', 'write'],
  );
});
test('failure receipt write error cannot replace the primary Error', () => {
  const primary = new Error('primary'),
    writeError = new Error('disk');
  assert.throws(
    () =>
      persistBenchmarkFailure(
        () => {
          throw writeError;
        },
        {},
        primary,
      ),
    (e) => {
      assert.deepEqual(e.errors, [primary, writeError]);
      return true;
    },
  );
});
test('normal watcher verifies direct live parent and removes all own listeners once', () => {
  const f = fixture(),
    watch = watchBenchmarkOwner(() => assert.fail('stop'), f.options);
  watch.assertRunning();
  assert.equal(f.inspections, 2);
  watch.close();
  watch.close();
  assert.equal(f.cleared, 1);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(f.proc.listenerCount(signal), 0);
  assert.equal(watch.export().closed, true);
  assert.equal(watch.export().stopped, false);
});
test('missing explicit parent is rejected before listener or child setup', () => {
  const f = fixture();
  delete f.proc.env.SAPILUME_BENCHMARK_OWNER_PID;
  assert.throws(() => watchBenchmarkOwner(() => {}, f.options), /explicit benchmark owner PID/);
  assert.equal(f.proc.eventNames().length, 0);
});
test('malformed or unsafe explicit parent is rejected', () => {
  for (const value of ['', '1', '0', '-1', '1.5', 'x', '9007199254740992']) {
    const f = fixture();
    assert.throws(() => watchBenchmarkOwner(() => {}, { ...f.options, parentPidText: value }));
    assert.equal(f.proc.eventNames().length, 0);
  }
});
test('non-direct parent is rejected before listeners', () => {
  const f = fixture();
  f.proc.ppid = 23456;
  assert.throws(() => watchBenchmarkOwner(() => {}, f.options), /direct benchmark parent/);
  assert.equal(f.proc.eventNames().length, 0);
});
test('already absent parent is rejected before listeners', () => {
  const f = fixture();
  f.die();
  assert.throws(() => watchBenchmarkOwner(() => {}, f.options), { code: 'ESRCH' });
  assert.equal(f.proc.eventNames().length, 0);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  test(`${signal} stops exactly once and the next boundary throws the original stop`, () => {
    const f = fixture(),
      stops = [];
    const watch = watchBenchmarkOwner((e) => stops.push(e), f.options);
    try {
      f.proc.emit(signal);
      f.proc.emit(signal);
      assert.equal(stops.length, 1);
      assert.equal(f.proc.exitCode, 1);
      assert.throws(() => watch.assertRunning(), exactError(stops[0]));
    } finally {
      watch.close();
    }
  });
test('parent death is observed by the fixed poll', () => {
  const f = fixture(),
    stops = [];
  const watch = watchBenchmarkOwner((e) => stops.push(e), f.options);
  try {
    f.die();
    f.poll();
    assert.equal(stops[0].code, 'ESRCH');
    assert.throws(() => watch.assertRunning(), exactError(stops[0]));
  } finally {
    watch.close();
  }
});
test('synchronous boundary detects parent death without waiting for a timer', () => {
  const f = fixture(),
    stops = [];
  const watch = watchBenchmarkOwner((e) => stops.push(e), f.options);
  try {
    f.die();
    assert.throws(() => watch.assertRunning(), { code: 'ESRCH' });
    assert.equal(stops.length, 1);
  } finally {
    watch.close();
  }
});
test('reparenting is a stop even if the old PID still exists', () => {
  const f = fixture();
  const watch = watchBenchmarkOwner(() => {}, f.options);
  try {
    f.proc.ppid = 54321;
    assert.throws(() => watch.assertRunning(), /direct benchmark parent/);
  } finally {
    watch.close();
  }
});
test('closed watcher rejects further work', () => {
  const f = fixture(),
    watch = watchBenchmarkOwner(() => {}, f.options);
  watch.close();
  assert.throws(() => watch.assertRunning(), /already closed/);
});
test('listener setup failure removes earlier registrations', () => {
  const f = fixture(),
    primary = new Error('registration'),
    original = f.proc.on;
  f.proc.on = function (signal, fn) {
    if (signal === 'SIGTERM') throw primary;
    return original.call(this, signal, fn);
  };
  assert.throws(() => watchBenchmarkOwner(() => {}, f.options), exactError(primary));
  assert.equal(f.proc.eventNames().length, 0);
});
test('timer setup failure removes all signal registrations', () => {
  const f = fixture(),
    primary = new Error('timer');
  assert.throws(
    () =>
      watchBenchmarkOwner(() => {}, {
        ...f.options,
        setInterval() {
          throw primary;
        },
      }),
    exactError(primary),
  );
  assert.equal(f.proc.eventNames().length, 0);
});
test('wrapper passes one AbortSignal and unchanged command arguments to the existing owner', async () => {
  const f = fixture(),
    w = writer();
  let calls = 0;
  const owner = createBenchmarkProcessOwner(
    async (exe, args, options) => {
      calls++;
      assert.equal(exe, 'node');
      assert.deepEqual(args, ['child']);
      assert.deepEqual(Object.keys(options).sort(), ['cwd', 'env', 'signal', 'timeout']);
      assert(options.signal instanceof AbortSignal);
      return successful();
    },
    { ...f.options, writeFile: w.write },
  );
  try {
    await owner.run('node', ['child'], launchOptions);
    assert.equal(calls, 1);
  } finally {
    owner.close();
  }
});
test('active abort is awaited and prevents the following command', async () => {
  const f = fixture(),
    w = writer(),
    childError = Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
  let calls = 0;
  const owner = createBenchmarkProcessOwner(
    async (_exe, _args, { signal }) => {
      calls++;
      f.proc.emit('SIGHUP');
      assert.equal(signal.aborted, true);
      return { ...successful(), error: childError };
    },
    { ...f.options, writeFile: w.write },
  );
  try {
    await assert.rejects(owner.run('node', [], launchOptions), (e) => {
      assert.equal(e.errors[0], childError);
      return true;
    });
    await assert.rejects(owner.run('node', [], launchOptions));
    assert.equal(calls, 1);
    assert.equal(w.calls.length, 2);
  } finally {
    owner.close();
  }
});
test('stop before launch produces no call or fabricated process receipt', async () => {
  const f = fixture(),
    w = writer();
  let calls = 0;
  const owner = createBenchmarkProcessOwner(
    async () => {
      calls++;
      return successful();
    },
    { ...f.options, writeFile: w.write },
  );
  try {
    f.proc.emit('SIGINT');
    await assert.rejects(owner.run('node', [], launchOptions));
    assert.equal(calls, 0);
    assert.equal(w.calls.length, 0);
  } finally {
    owner.close();
  }
});
test('canonical owner throw stays UNKNOWN through the wrapper', async () => {
  const f = fixture(),
    w = writer(),
    primary = new Error('owner cleanup');
  const owner = createBenchmarkProcessOwner(
    async () => {
      throw primary;
    },
    { ...f.options, writeFile: w.write },
  );
  try {
    await assert.rejects(owner.run('node', [], launchOptions), exactError(primary));
    assert.equal(readReceipt(w).retirement, 'UNKNOWN');
  } finally {
    owner.close();
  }
});
test('stopped parent after a successful child still rejects and records retirement', async () => {
  const f = fixture(),
    w = writer();
  const owner = createBenchmarkProcessOwner(
    async () => {
      f.die();
      return successful();
    },
    { ...f.options, writeFile: w.write },
  );
  try {
    await assert.rejects(owner.run('node', [], launchOptions), { code: 'ESRCH' });
    assert.equal(readReceipt(w).retirement, 'CONFIRMED');
  } finally {
    owner.close();
  }
});

const benchmark = readFileSync(new URL('./benchmark-core-chain.mjs', import.meta.url), 'utf8');
function functionSource(name) {
  const start = benchmark.indexOf(`export function ${name}(`);
  assert(start >= 0);
  return benchmark.slice(start, benchmark.indexOf('\n}\n', start) + 2);
}
test('R03 segment nonzero is accepted only by the unchanged real validator', () => {
  const known = new WeakSet(),
    original = 'original',
    accepted = 'accepted';
  const validate = new Function(
    'assert',
    'knownResourceFailures',
    'ORIGINAL_BASE',
    'ACCEPTED_SQLITE_BASE',
    functionSource('validateSegment').replace('export function', 'return function'),
  )(assert, known, original, accepted);
  const identity = { originalProductionBase: original },
    part = { cell: 'R03', arm: 'A', block: 0, segment: 'A1', samples: 1 };
  const record = {
    identity,
    cell: 'R03',
    block: 0,
    segment: 'A1',
    requestedSamples: 1,
    samples: [{ ordinal: 0, oracle: {} }],
    status: 'FAILED',
    failureKind: 'CHILD_RSS_LIMIT',
    failure: 'rss',
    resources: { observed_peak_child_rss: 268435457, rssSamples: 1, pollingIntervalMs: 25 },
  };
  const tests = {
    success: false,
    numFailedTests: 1,
    numTotalTests: 1,
    testResults: [{ message: '', assertionResults: [{ title: 'R03', status: 'failed', failureMessages: ['ChildRssLimitError: rss\nstack'] }] }],
  };
  const receipt = persistRetiredResult(output, { ...successful(), status: 1 }, { segment: true, writeFile() {} });
  assert.equal(validate(record, part, identity, receipt, tests), true);
  assert(known.has(record));
  assert.throws(() => validate(record, { ...part, arm: 'B' }, identity, receipt, tests));
  assert.throws(() => validate({ ...record, cell: 'R02' }, { ...part, cell: 'R02' }, identity, receipt, tests));
  assert.throws(() => validate(record, part, identity, receipt, tests, 'Unhandled Rejection'));
});
test('canonical runner brackets all launch types, segment boundaries, final report and cleanup', () => {
  assert.match(benchmark, /if \(process.platform !== 'win32'\) owner = createBenchmarkProcessOwner\(runMacosNativeCommand\)/);
  assert.match(benchmark, /return owner.run\(executable, args/);
  assert.match(benchmark, /for \(let i = 0; i < plan.length; i\+\+\) \{\s+owner\?\.assertRunning\(\)/);
  assert.match(benchmark, /owner\?\.assertRunning\(\);\s+save\('report.json', report\);\s+owner\?\.assertRunning\(\)/);
  assert.match(benchmark, /finally \{\s+owner\?\.close\(\)/);
  for (const stem of ['typecheck-', 'local-gate-process', 'post-gate-build']) assert(benchmark.includes(stem));
});
test('new common helper and pure test are explicit narrow harness paths', () => {
  const paths = ['scripts/core-chain-process-lifecycle.mjs', 'scripts/core-chain-process-lifecycle.test.mjs'];
  for (const path of paths) assert.equal(benchmark.split(`'${path}'`).length - 1, 2);
});
test('diagnostic error records retain all aggregate members', () => {
  assert.deepEqual(
    errorRecord(new AggregateError([new Error('a'), 'b'], 'both')).errors.map((x) => x.message),
    ['a', 'b'],
  );
});
test('error records preserve cause, stack, exit status and cycles without serializing arbitrary objects', () => {
  const cause = new Error('cause'),
    error = Object.assign(new Error('outer', { cause }), { code: 'COMMAND_EXIT', signal: 'SIGTERM', exitCode: 7 });
  cause.cause = error;
  error.privateData = { secret: 'not recorded' };
  const record = errorRecord(error);
  assert.equal(record.stack, error.stack);
  assert.equal(record.exitCode, 7);
  assert.equal(record.cause.message, 'cause');
  assert.equal(record.cause.cause.name, 'CircularErrorReference');
  assert.equal(record.privateData, undefined);
});
test('actual CLI catch prints ordered primary/write details and sets failing exit status', async () => {
  const start = benchmark.lastIndexOf('  } catch (error) {'),
    end = benchmark.indexOf('\n  }', start + 1);
  const body = benchmark.slice(start + '  } catch (error) {'.length, end);
  const primary = new Error('child'),
    writeError = new Error('failure-file'),
    aggregate = new AggregateError([primary, writeError], 'both');
  const proc = {};
  let output;
  const run = new Function('error', 'process', 'reportBenchmarkError', body);
  run(aggregate, proc, (e) =>
    reportBenchmarkError(e, (text) => {
      output = text;
    }),
  );
  assert.equal(proc.exitCode, 1);
  assert.deepEqual(
    JSON.parse(output).errors.map((e) => e.message),
    ['child', 'failure-file'],
  );
  const stderrError = new Error('stderr');
  assert.throws(
    () =>
      run(aggregate, proc, (e) =>
        reportBenchmarkError(e, () => {
          throw stderrError;
        }),
      ),
    (e) => {
      assert.deepEqual(e.errors, [aggregate, stderrError]);
      return true;
    },
  );
});

test('original plan, validators and statistics retain exact frozen function bytes', () => {
  const expected = {
    segmentPlan: '3fc0221bc271b51161a662e5086f0e1cc761e9a15272b2a40f2c35bb653efdd6',
    testFile: '898188a83da530515832e098b0a5546ec791d49a9e36f69cca1dd51058fd4c40',
    nearestRank: '89ff0b645abf3204c4f40a766d1aad2de8f149d9503d0aedf2d0d963f993329d',
    distribution: 'e2ad5781279a9ccd2a4a3efc58ab147e93345c9186b3e422a62d283552ce1fb5',
    pairedBootstrap: 'aec4da8f824bd47d298eb83f465135b79901466e60253544e281e2c9dfba2af4',
    nonRegression: 'fbf574ab23ec3a2f158d7f5fb85b55b492b9d4658249831b8a0ef61f597d159f',
    validateSegment: 'f02794dc23c018276501f099be992523b5b57789539a0c0f76a365fbea64cf04',
    compareSegments: '65658115560d1e348bdaf1e84d91967b1361957c5672943ae145973ff3f82ec2',
    stableGainFromComparisons: 'cf1e1735e9598522963f1133abe0c7334312cb30702e87eb93e8482bf9448d71',
    validateFinalIdentityManifest: '67bb1f07fd20467959b786161808916116c43d318d162c51baa076c9d9f9ce96',
    parseArguments: '402f607c1bebe966b9084cfcb1e78309b8b7a617dca4667baef0c15348781da9',
  };
  for (const [name, digest] of Object.entries(expected)) assert.equal(createHash('sha256').update(functionSource(name)).digest('hex'), digest, name);
});
test('existing Windows Job owner launch remains byte-identical without a Mac owner requirement', () => {
  const start = benchmark.indexOf('        const receiptPath = path.join(outputRoot, `${stem}.process.json`);');
  const end = benchmark.indexOf('\n      }\n    };', start);
  assert.equal(createHash('sha256').update(benchmark.slice(start, end)).digest('hex'), 'bb4ec0106499cc23e05a4f26afdaf6a519a8e003a47eecd20aae178d1f504549');
});
