import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
