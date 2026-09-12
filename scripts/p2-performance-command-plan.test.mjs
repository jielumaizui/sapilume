import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  assertP2WindowsPerformancePlan,
  deriveSerialPlanDeadline,
  P2_PLATFORM_PERFORMANCE_GATE_PLAN,
  P2_WINDOWS_PERFORMANCE_LEAF_PLAN,
  runSerialGatePlan,
} from './p2-performance-command-plan.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const minute = 60_000;

test('binds the Windows leaf plan to the exact package-script DAG and nested platform gates', () => {
  const scripts = JSON.parse(readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8')).scripts;
  assert.doesNotThrow(() => assertP2WindowsPerformancePlan(scripts, (message) => assert.fail(message)));
  assert.deepEqual(
    P2_PLATFORM_PERFORMANCE_GATE_PLAN.map(({ gateFile }) => gateFile),
    ['p2-portable-gate.mjs', 'p2-lifecycle-gate.mjs', 'p2-restore-gate.mjs', 'p2-package-gate.mjs', 'p2-diagnostics-gate.mjs'],
  );
  assert.equal(deriveSerialPlanDeadline(P2_WINDOWS_PERFORMANCE_LEAF_PLAN), 692 * minute);
});

test('rejects an aggregate leaf or nested parent shorter than its legal subtree', () => {
  const scripts = JSON.parse(readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8')).scripts;
  const shortLeafPlan = P2_WINDOWS_PERFORMANCE_LEAF_PLAN.map((leaf) =>
    leaf.script === 'test:performance:p1-global:backup-large' ? { ...leaf, deadlineMilliseconds: 15 * minute } : leaf,
  );
  assert.throws(() => assertP2WindowsPerformancePlan(scripts, (message) => assert.fail(message), { leafPlan: shortLeafPlan }), /backup-large/u);
  const shortPlatformPlan = P2_PLATFORM_PERFORMANCE_GATE_PLAN.map((gate) =>
    gate.gateFile === 'p2-portable-gate.mjs' ? { ...gate, deadlineMilliseconds: 15 * minute } : gate,
  );
  assert.throws(() => assertP2WindowsPerformancePlan(scripts, (message) => assert.fail(message), { platformPlan: shortPlatformPlan }), /p2-portable-gate/u);
});

test('does not cut off a 30-minute leaf at the former 15-minute aggregate boundary', () => {
  const plan = [
    { script: 'leaf-a', deadlineMilliseconds: 30 * minute },
    { script: 'leaf-b', deadlineMilliseconds: 10 * minute },
    { script: 'leaf-c', deadlineMilliseconds: 10 * minute },
  ];
  const durations = new Map([
    ['leaf-a', 16 * minute],
    ['leaf-b', 5 * minute],
    ['leaf-c', 5 * minute],
  ]);
  let clock = 0;
  const allowed = [];
  const result = runSerialGatePlan(
    plan,
    (leaf, deadlineMilliseconds) => {
      allowed.push([leaf.script, deadlineMilliseconds]);
      clock += durations.get(leaf.script);
      return { passed: true, timedOut: false, status: 0, detail: null };
    },
    () => clock,
  );
  assert.equal(result.status, 'PASS');
  assert.deepEqual(allowed, [
    ['leaf-a', 30 * minute],
    ['leaf-b', 10 * minute],
    ['leaf-c', 10 * minute],
  ]);
  assert.deepEqual(result.completed, ['leaf-a', 'leaf-b', 'leaf-c']);
});

test('fails beyond the derived aggregate deadline and names every unexecuted leaf', () => {
  const plan = [
    { script: 'leaf-a', deadlineMilliseconds: 30 * minute },
    { script: 'leaf-b', deadlineMilliseconds: 10 * minute },
    { script: 'leaf-c', deadlineMilliseconds: 10 * minute },
    { script: 'leaf-d', deadlineMilliseconds: 10 * minute },
  ];
  const durations = new Map([
    ['leaf-a', 30 * minute],
    ['leaf-b', 10 * minute],
    ['leaf-c', 21 * minute],
  ]);
  let clock = 0;
  const result = runSerialGatePlan(
    plan,
    (leaf) => {
      clock += durations.get(leaf.script);
      return { passed: true, timedOut: false, status: 0, detail: null };
    },
    () => clock,
  );
  assert.equal(result.status, 'RED');
  assert.equal(result.failure.kind, 'AGGREGATE_DEADLINE_EXCEEDED');
  assert.equal(result.failure.timedOut, true);
  assert.equal(result.current, 'leaf-c');
  assert.deepEqual(result.completed, ['leaf-a', 'leaf-b']);
  assert.deepEqual(result.notExecuted, ['leaf-d']);
  assert.deepEqual(
    result.results.map(({ status }) => status),
    ['PASS', 'PASS', 'RED', 'BLOCKED'],
  );
});

test('records a bounded leaf RED and continues every later executable leaf', () => {
  const plan = [
    { script: 'leaf-a', deadlineMilliseconds: minute },
    { script: 'leaf-b', deadlineMilliseconds: minute },
    { script: 'leaf-c', deadlineMilliseconds: minute },
  ];
  let clock = 0;
  const visited = [];
  const result = runSerialGatePlan(
    plan,
    (leaf, deadlineMilliseconds) => {
      visited.push(leaf.script);
      clock += deadlineMilliseconds;
      return leaf.script === 'leaf-b'
        ? { passed: false, timedOut: true, status: 124, detail: 'bounded timeout' }
        : { passed: true, timedOut: false, status: 0, detail: null };
    },
    () => clock,
  );
  assert.equal(result.status, 'RED');
  assert.equal(result.failure.kind, 'LEAF_FAILED');
  assert.equal(result.failure.timedOut, true);
  assert.equal(result.failure.status, 124);
  assert.deepEqual(visited, ['leaf-a', 'leaf-b', 'leaf-c']);
  assert.deepEqual(result.completed, ['leaf-a', 'leaf-c']);
  assert.deepEqual(result.notExecuted, []);
  assert.deepEqual(
    result.results.map(({ status }) => status),
    ['PASS', 'RED', 'PASS'],
  );
});

test('blocks later leaves after an unsafe executor failure', () => {
  const plan = [
    { script: 'leaf-a', deadlineMilliseconds: minute },
    { script: 'leaf-b', deadlineMilliseconds: minute },
    { script: 'leaf-c', deadlineMilliseconds: minute },
  ];
  const visited = [];
  let clock = 0;
  const result = runSerialGatePlan(
    plan,
    (leaf) => {
      visited.push(leaf.script);
      clock += 1;
      return leaf.script === 'leaf-b'
        ? { passed: false, continuable: false, timedOut: false, status: null, detail: 'cleanup receipt invalid' }
        : { passed: true, continuable: true, timedOut: false, status: 0, detail: null };
    },
    () => clock,
  );
  assert.deepEqual(visited, ['leaf-a', 'leaf-b']);
  assert.deepEqual(result.notExecuted, ['leaf-c']);
  assert.deepEqual(
    result.results.map(({ status }) => status),
    ['PASS', 'RED', 'BLOCKED'],
  );
});

test('retains an unsafe blocker when the final leaf has no blocked descendants', () => {
  const plan = [
    { script: 'leaf-a', deadlineMilliseconds: minute },
    { script: 'leaf-b', deadlineMilliseconds: minute },
  ];
  const visited = [];
  let clock = 0;
  const result = runSerialGatePlan(
    plan,
    (leaf) => {
      visited.push(leaf.script);
      clock += 1;
      return leaf.script === 'leaf-b'
        ? { passed: false, continuable: false, timedOut: false, status: null, detail: 'final cleanup receipt invalid' }
        : { passed: true, continuable: true, timedOut: false, status: 0, detail: null };
    },
    () => clock,
  );
  assert.deepEqual(visited, ['leaf-a', 'leaf-b']);
  assert.deepEqual(result.notExecuted, []);
  assert.deepEqual(result.blocker, {
    kind: 'LEAF_FAILED',
    source: 'leaf-b',
    timedOut: false,
    status: null,
    detail: 'final cleanup receipt invalid',
  });
});
