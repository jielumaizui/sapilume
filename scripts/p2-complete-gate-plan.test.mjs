import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { localAggregateCommandTimeoutMs, runCompleteGatePlan } from './p2-complete-gate-plan.mjs';

test('complete local commands cover preparation and serial suites without widening individual commands', () => {
  const minute = 60_000;
  assert.ok(localAggregateCommandTimeoutMs(['test']) >= (15 + 15 + 15 + 35 + 15) * minute);
  assert.ok(localAggregateCommandTimeoutMs(['test:coverage']) >= (15 + 35 + 15 + 15) * minute);
  assert.ok(localAggregateCommandTimeoutMs(['test:e2e']) >= (15 + 15 + 89.5 + 15) * minute);
  for (const command of [['build'], ['test', '--filter', '@sapilume/core'], ['test:performance'], ['check:p1-global-invariants'], ['toString'], []]) {
    assert.equal(localAggregateCommandTimeoutMs(command), undefined);
  }
});

test('the local gate gives serial suites their aggregate deadlines on both supported platforms', () => {
  const source = readFileSync(new URL('./p2-06-local-gate.mjs', import.meta.url), 'utf8');
  const declaration = source.match(/function runTotalGateCommand\(runtime, command\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(declaration, 'the actual local-gate command dispatcher must be present');
  for (const platform of ['darwin', 'win32']) {
    const dispatch = runInNewContext(`${declaration}; runTotalGateCommand`, {
      process: { platform },
      localAggregateCommandTimeoutMs,
      processOutcome: (result) => result,
    });
    for (const command of [['test'], ['test:coverage'], ['test:e2e'], ['build']]) {
      const result = dispatch({ pnpmResult: (args, options) => ({ args, timeoutMs: options.timeoutMs }) }, command);
      assert.equal(result.args, command);
      assert.equal(result.timeoutMs, localAggregateCommandTimeoutMs(command), `${platform}: ${command[0]}`);
    }
  }
});

const plan = Object.freeze([
  Object.freeze({ label: 'stage-a', command: Object.freeze(['a']) }),
  Object.freeze({ label: 'stage-b', command: Object.freeze(['b']) }),
  Object.freeze({ label: 'stage-c', command: Object.freeze(['c']) }),
]);

test('records a RED and continues every remaining executable gate', () => {
  const visited = [];
  const receipt = runCompleteGatePlan(plan, (entry) => {
    visited.push(entry.label);
    return entry.label === 'stage-b'
      ? { passed: false, continuable: true, timedOut: false, status: 7, detail: 'assertion failed' }
      : { passed: true, continuable: true, timedOut: false, status: 0, detail: null };
  });

  assert.deepEqual(visited, ['stage-a', 'stage-b', 'stage-c']);
  assert.equal(receipt.status, 'RED');
  assert.deepEqual(receipt.counts, { total: 3, pass: 2, red: 1, blocked: 0 });
  assert.deepEqual(
    receipt.results.map(({ label, status }) => [label, status]),
    [
      ['stage-a', 'PASS'],
      ['stage-b', 'RED'],
      ['stage-c', 'PASS'],
    ],
  );
  assert.equal(receipt.blocker, null);
});

test('marks later gates BLOCKED only when the executor cannot safely continue', () => {
  const visited = [];
  const receipt = runCompleteGatePlan(plan, (entry) => {
    visited.push(entry.label);
    return entry.label === 'stage-b'
      ? { passed: false, continuable: false, timedOut: false, status: null, detail: 'cleanup receipt invalid' }
      : { passed: true, continuable: true, timedOut: false, status: 0, detail: null };
  });

  assert.deepEqual(visited, ['stage-a', 'stage-b']);
  assert.deepEqual(
    receipt.results.map(({ label, status }) => [label, status]),
    [
      ['stage-a', 'PASS'],
      ['stage-b', 'RED'],
      ['stage-c', 'BLOCKED'],
    ],
  );
  assert.deepEqual(receipt.counts, { total: 3, pass: 1, red: 1, blocked: 1 });
  assert.deepEqual(receipt.blocker, {
    kind: 'EXECUTOR_UNSAFE_TO_CONTINUE',
    source: 'stage-b',
    detail: 'cleanup receipt invalid',
  });
});

test('turns a thrown executor failure into RED plus bounded BLOCKED results', () => {
  const receipt = runCompleteGatePlan(plan, (entry) => {
    if (entry.label === 'stage-b') throw new Error('launcher disappeared');
    return { passed: true, continuable: true, timedOut: false, status: 0, detail: null };
  });

  assert.deepEqual(
    receipt.results.map(({ status }) => status),
    ['PASS', 'RED', 'BLOCKED'],
  );
  assert.equal(receipt.results[1].detail, 'launcher disappeared');
});

test('treats a malformed executor outcome as unsafe instead of continuing', () => {
  const receipt = runCompleteGatePlan(plan, (entry) =>
    entry.label === 'stage-b' ? { passed: false } : { passed: true, continuable: true, timedOut: false, status: 0, detail: null },
  );

  assert.deepEqual(
    receipt.results.map(({ status }) => status),
    ['PASS', 'RED', 'BLOCKED'],
  );
  assert.equal(receipt.results[1].detail, 'executor returned an invalid outcome: stage-b');
});

test('rejects duplicate labels before executing any gate', () => {
  let called = false;
  assert.throws(
    () =>
      runCompleteGatePlan(
        [
          { label: 'duplicate', command: ['a'] },
          { label: 'duplicate', command: ['b'] },
        ],
        () => {
          called = true;
          return { passed: true };
        },
      ),
    /duplicate plan entry label/u,
  );
  assert.equal(called, false);
});

// Execute the actual receipt-owner source with real temporary directories.
// Only command/runtime boundaries are injected; this does not run native or Core gates.
function exerciseLocalReceiptOwner({ runtimeFailure, cleanupFailure, nodeStatus = 0 } = {}) {
  const source = readFileSync(new URL('./p2-06-local-gate.mjs', import.meta.url), 'utf8');
  const commands = source.match(/const TOTAL_GATE_COMMANDS = Object\.freeze\(\[[\s\S]*?\n\]\);/u)?.[0];
  const outcome = source.match(/function processOutcome\(result, \{ blockOnFailure = false \} = \{\}\) \{[\s\S]*?\n\}/u)?.[0];
  const ownerOffset = source.lastIndexOf('\ntry {');
  assert.ok(commands && outcome && ownerOffset !== -1, 'the complete actual receipt owner must be extracted');
  const root = mkdtempSync(join(tmpdir(), 'sapilume-local-receipt-test-'));
  const stderr = [];
  const stdout = [];
  const invoked = [];
  let receiptRoot;
  let cleanupCalls = 0;
  let runtimeCalls = 0;
  let receipt;
  let aggregatedErrors;
  const processState = {
    stdout: { write: (text) => stdout.push(text) },
    stderr: { write: (text) => stderr.push(text) },
    exitCode: undefined,
  };
  try {
    runInNewContext(`${commands}\n${outcome}\n${source.slice(ownerOffset + 1)}`, {
      ROOT: root,
      blueprintRoot: join(root, 'blueprint'),
      join,
      tmpdir: () => root,
      mkdtempSync: (prefix) => {
        receiptRoot = mkdtempSync(prefix);
        return receiptRoot;
      },
      rmSync: (path, options) => {
        assert.equal(path, receiptRoot);
        cleanupCalls += 1;
        if (cleanupFailure !== undefined) throw cleanupFailure;
        rmSync(path, options);
      },
      createP2GateRuntime: (options) => {
        runtimeCalls += 1;
        assert.equal(existsSync(receiptRoot), true);
        assert.equal(options.env.SAPILUME_BUILD_RECEIPT_PATH, join(receiptRoot, 'receipt.json'));
        assert.equal(options.requireNativeHeaders, true);
        if (runtimeFailure !== undefined) throw runtimeFailure;
        return { nodeResult: () => ({ status: nodeStatus }) };
      },
      runCompleteGatePlan: (entries, execute) => {
        receipt = runCompleteGatePlan(entries, (entry) => {
          invoked.push(entry.label);
          return execute(entry);
        });
        return receipt;
      },
      runTotalGateCommand: () => ({ passed: true, continuable: true, timedOut: false, status: 0, detail: null }),
      isWindowsProcessStartupFailure: () => false,
      Error,
      AggregateError: function captureAggregate(errors, message) {
        aggregatedErrors = errors;
        return new AggregateError(errors, message);
      },
      process: processState,
    });
    return {
      runtimeCalls,
      cleanupCalls,
      receipt,
      invoked,
      aggregatedErrors,
      directoryRemains: existsSync(receiptRoot),
      stderr: stderr.join(''),
      stdout: stdout.join(''),
      exitCode: processState.exitCode,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('runtime construction failure retires the already-created receipt directory before reporting the original error', () => {
  const original = new Error('native headers deliberately unavailable');
  const result = exerciseLocalReceiptOwner({ runtimeFailure: original });
  assert.equal(result.runtimeCalls, 1);
  assert.equal(result.cleanupCalls, 1);
  assert.equal(result.directoryRemains, false);
  assert.equal(result.receipt, undefined);
  assert.deepEqual(result.invoked, []);
  assert.equal(result.stderr, `${original.message}\n`);
  assert.equal(result.exitCode, 1);
});

test('the receipt-owner cleanup preserves the full successful seventeen-stage order', () => {
  const result = exerciseLocalReceiptOwner();
  assert.deepEqual(result.invoked, [
    'stage-00:toolchain-preflight',
    'stage-01:install',
    'stage-02:check:source-quality',
    'stage-03:build',
    'stage-04:typecheck',
    'stage-05:test',
    'stage-06:test:e2e',
    'stage-07:test:coverage',
    'stage-08:test:performance',
    'stage-09:test:p2-portable',
    'stage-10:test:p2-lifecycle',
    'stage-11:test:p2-restore',
    'stage-12:test:p2-package',
    'stage-13:test:p2-diagnostics',
    'stage-14:check:p2-standing',
    'stage-15:check:p1-global-invariants',
    'stage-16:check:p2-platform-reliability',
  ]);
  assert.deepEqual(result.receipt.counts, { total: 17, pass: 17, red: 0, blocked: 0 });
  assert.equal(result.cleanupCalls, 1);
  assert.equal(result.directoryRemains, false);
  assert.equal(result.stderr, '');
  assert.equal(result.exitCode, undefined);
});

test('toolchain failure remains RED with sixteen BLOCKED stages and still retires the receipt directory', () => {
  const result = exerciseLocalReceiptOwner({ nodeStatus: 3 });
  assert.deepEqual(result.invoked, ['stage-00:toolchain-preflight']);
  assert.deepEqual(result.receipt.counts, { total: 17, pass: 0, red: 1, blocked: 16 });
  assert.equal(result.receipt.status, 'RED');
  assert.equal(result.cleanupCalls, 1);
  assert.equal(result.directoryRemains, false);
  assert.equal(result.exitCode, 1);
});

test('receipt removal failure retains both the original runtime error and the cleanup error', () => {
  const original = new Error('runtime refused the candidate');
  const cleanup = new Error('receipt removal deliberately denied');
  const result = exerciseLocalReceiptOwner({ runtimeFailure: original, cleanupFailure: cleanup });
  assert.equal(result.aggregatedErrors.length, 2);
  assert.equal(result.aggregatedErrors[0], original);
  assert.equal(result.aggregatedErrors[1], cleanup);
  assert.equal(result.cleanupCalls, 1);
  assert.equal(result.directoryRemains, true);
  assert.match(result.stderr, /runtime refused the candidate; build receipt cleanup failed: receipt removal deliberately denied/u);
  assert.equal(result.exitCode, 1);
});

test('receipt removal failure cannot turn a successful plan into a successful process', () => {
  const cleanup = new Error('successful plan receipt removal failed');
  const result = exerciseLocalReceiptOwner({ cleanupFailure: cleanup });
  assert.equal(result.receipt.status, 'PASS');
  assert.equal(result.cleanupCalls, 1);
  assert.equal(result.directoryRemains, true);
  assert.equal(result.stderr, `${cleanup.message}\n`);
  assert.equal(result.exitCode, 1);
});
