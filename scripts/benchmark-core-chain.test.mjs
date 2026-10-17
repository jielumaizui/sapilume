import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareSegments,
  FUNCTIONAL_CELLS,
  nearestRank,
  nonRegression,
  pairedBootstrap,
  productionChanges,
  segmentPlan,
  testFile,
} from './benchmark-core-chain.mjs';

test('freezes the exact plan denominator, ABBA order and cold samples', () => {
  assert.equal(FUNCTIONAL_CELLS.length, 98);
  assert.equal(new Set(FUNCTIONAL_CELLS).size, 98);
  const plan = segmentPlan('final');
  for (const arm of ['A', 'B']) {
    const selected = plan.filter((x) => x.arm === arm);
    assert.equal(
      selected.filter((x) => !['COLD', 'FUNCTIONAL'].includes(x.segment)).reduce((sum, x) => sum + x.samples, 0),
      3927,
    );
    assert.equal(
      selected.filter((x) => x.segment === 'COLD').reduce((sum, x) => sum + x.samples, 0),
      10,
    );
    assert.equal(selected.filter((x) => x.segment === 'FUNCTIONAL').length, 98);
  }
  for (const scope of ['p01', 'p02']) {
    const plan = segmentPlan(scope);
    assert.deepEqual(
      plan.slice(0, 4).map((x) => x.segment),
      ['A1', 'B1', 'B2', 'A2'],
    );
    assert.equal(plan.length, (scope === 'p01' ? 14 : 6) * 12);
    assert.ok(plan.every((x) => x.samples === 30 && x.warmups === 3));
  }
  const baseline = segmentPlan('baseline');
  assert.equal(baseline.filter((x) => x.segment === 'PREFLIGHT').length, 30);
  assert.equal(baseline.filter((x) => x.segment === 'FUNCTIONAL').length, 98);
  assert.equal(baseline.filter((x) => /^[AB][12]$/.test(x.segment)).length, 8);
  for (const cell of new Set(plan.map((x) => x.cell))) assert.ok(testFile(cell).endsWith('.test.ts'));
  assert.throws(() => segmentPlan('quick'));
  assert.throws(() => testFile('S15'));
});

test('nearest rank never interpolates and rejects absent/nonfinite data', () => {
  assert.equal(nearestRank([3, 1, 2, 4], 0.95), 4);
  assert.equal(nearestRank([3, 1, 2, 4], 0.5), 2);
  for (const values of [[], [NaN], [Infinity], [-1]]) assert.throws(() => nearestRank(values, 0.95));
});

test('paired hierarchical bootstrap keeps exact constant effects and seed reproducibility', () => {
  const equal = Array.from({ length: 3 }, () => Array.from({ length: 30 }, () => [100, 80, 100, 80]));
  const effect = pairedBootstrap(equal);
  assert.deepEqual(effect.ratio95, [0.8, 0.8]);
  assert.deepEqual(effect.difference95, [-20, -20]);
  assert.equal(nonRegression(effect), 'NO_REGRESSION');
  const variable = equal.map((block, b) => block.map((q, i) => q.map((x, j) => x + b * 10 + i + j)));
  assert.deepEqual(pairedBootstrap(variable), pairedBootstrap(variable));
  assert.throws(() => pairedBootstrap([[[0, 1, 0, 1]]]));
  assert.throws(() => pairedBootstrap([[[1, 2, 3]]]));
});

test('a definite slowdown is rejected even below epsilon, ambiguity is not a pass', () => {
  const classify = (interval) => nonRegression({ difference95: interval, base: { p95: 100 } });
  assert.equal(classify([0.01, 0.2]), 'REGRESSION');
  assert.equal(classify([-0.5, 0.8]), 'WITHIN_RESOLUTION');
  assert.equal(classify([-0.5, 1.01]), 'INCONCLUSIVE');
  assert.equal(classify([-0.5, 0]), 'NO_REGRESSION');
});

test('comparison rejects missing denominators, duplicate ordinals and changed business facts', () => {
  const records = ['A1', 'B1', 'A2', 'B2'].map((segment) => ({
    block: 0,
    segment,
    status: 'COMPLETE',
    requestedSamples: 1,
    samples: [{ ordinal: 0, contextMs: 10, oracle: { body: 'exact' } }],
  }));
  assert.deepEqual(compareSegments(records, 'contextMs').ratio95, [1, 1]);
  assert.throws(() => compareSegments(records.slice(1), 'contextMs'));
  const changed = structuredClone(records);
  changed[1].samples[0].oracle.body = 'different';
  assert.throws(() => compareSegments(changed, 'contextMs'));
  const bad = structuredClone(records);
  bad[1].samples[0].ordinal = 1;
  assert.throws(() => compareSegments(bad, 'contextMs'));
});

test('strict CLI rejects unknown scopes, duplicates and incomplete or positional arguments', async () => {
  const { parseArguments } = await import('./benchmark-core-chain.mjs');
  const args = [
    '--base-root',
    '/base',
    '--candidate-root',
    '/candidate',
    '--output-root',
    '/out',
    '--scope',
    'p01',
    '--node-archive',
    '/node',
    '--node-headers-archive',
    '/headers',
  ];
  assert.equal(parseArguments(args).scope, 'p01');
  for (const bad of [
    args.slice(0, -1),
    [...args, '--scope', 'p02'],
    [...args, '--unknown', 'value'],
    ['base', ...args.slice(1)],
    args.map((x) => (x === 'p01' ? 'quick' : x)),
  ])
    assert.throws(() => parseArguments(bad));
});

test('comparison requires an oracle but only pairs equal logical inputs', () => {
  const records = ['A1', 'B1', 'A2', 'B2'].map((segment) => ({
    block: 0,
    segment,
    status: 'COMPLETE',
    requestedSamples: 1,
    samples: [{ ordinal: 0, contextMs: 10, oracle: { pair: segment.endsWith('1') ? 1 : 2 } }],
  }));
  assert.deepEqual(compareSegments(records, 'contextMs').ratio95, [1, 1]);
  const missing = structuredClone(records);
  for (const row of missing) delete row.samples[0].oracle;
  assert.throws(() => compareSegments(missing, 'contextMs'));
});

test('classifies only exact existing test support owners outside the production scope', () => {
  assert.deepEqual(
    productionChanges([
      'scripts/p1-global-source-invariant-model-rules.mjs',
      'scripts/p1-global-source-context-invariant-cases.mjs',
      'scripts/p2-adverse-mutations/context-evidence.mjs',
      'apps/core/src/modules/context/worker/context-worker-selection.test.ts',
      'docs/p6-execution-record.md',
      'scripts/another.mjs',
      'apps/core/src/modules/context/worker/context-worker-selection.ts',
    ]),
    ['scripts/another.mjs', 'apps/core/src/modules/context/worker/context-worker-selection.ts'],
  );
});

function resourceFailureFixture() {
  const identity = { originalProductionBase: '4e0318600f3cfcde48eccb9090d215df6a329ec0', commit: 'frozen-harness' };
  const part = { arm: 'A', cell: 'R03', block: 0, segment: 'A1', samples: 1 };
  const record = {
    identity,
    cell: 'R03',
    block: 0,
    segment: 'A1',
    requestedSamples: 1,
    samples: [{ ordinal: 0, contextMs: 10, oracle: { body: 'exact' } }],
    status: 'FAILED',
    failureKind: 'CHILD_RSS_LIMIT',
    failure: 'Context child RSS 300000000 exceeds 268435456 bytes',
    resources: { observed_peak_child_rss: 300000000, rssSamples: 100, pollingIntervalMs: 25 },
  };
  const processReceipt = { exitCode: 1, error: null, timedOut: false, cleanupStatus: 'PASS', activeAfterCleanup: 0 };
  const testReceipt = {
    success: false,
    numFailedTests: 1,
    numTotalTests: 1,
    testResults: [
      { message: '', assertionResults: [{ title: 'R03', status: 'failed', failureMessages: [`ChildRssLimitError: ${record.failure}\n at close`] }] },
    ],
  };
  return { record, part, identity, processReceipt, testReceipt };
}

test('only proven original A/R03 RSS failure enters timing, without rewriting FAILED', async () => {
  const { validateSegment } = await import('./benchmark-core-chain.mjs');
  const x = resourceFailureFixture();
  assert.equal(validateSegment(x.record, x.part, x.identity, x.processReceipt, x.testReceipt), true);
  assert.equal(x.record.status, 'FAILED');
  const records = ['A1', 'B1', 'A2', 'B2'].map((segment) =>
    segment === 'A1'
      ? x.record
      : {
          block: 0,
          segment,
          status: 'COMPLETE',
          requestedSamples: 1,
          samples: [{ ordinal: 0, contextMs: 10, oracle: { body: 'exact' } }],
        },
  );
  assert.deepEqual(compareSegments(records, 'contextMs').ratio95, [1, 1]);
  assert.throws(() => compareSegments(structuredClone(records), 'contextMs'), /Unvalidated/);
  records[1].samples[0].oracle.body = 'changed';
  assert.throws(() => compareSegments(records, 'contextMs'), /equivalence/);
});

test('known resource exception cannot hide wrong arm, corpus, source, errors or cleanup', async () => {
  const { validateSegment } = await import('./benchmark-core-chain.mjs');
  const mutations = [
    (x) => {
      x.part.cell = x.record.cell = 'R02';
    },
    (x) => {
      x.part.arm = 'B';
    },
    (x) => {
      x.identity.originalProductionBase = null;
    },
    (x) => {
      x.record.identity = { ...x.identity, commit: 'different' };
    },
    (x) => {
      x.record.samples = [];
    },
    (x) => {
      x.record.samples[0].ordinal = 1;
    },
    (x) => {
      x.part.samples = x.record.requestedSamples = 2;
      x.record.samples.push(x.record.samples[0]);
    },
    (x) => {
      delete x.record.samples[0].oracle;
    },
    (x) => {
      x.record.failureKind = 'OTHER';
    },
    (x) => {
      x.processReceipt.timedOut = true;
    },
    (x) => {
      x.processReceipt.exitCode = 137;
    },
    (x) => {
      x.processReceipt.error = 'spawn failed';
    },
    (x) => {
      delete x.processReceipt.cleanupStatus;
    },
    (x) => {
      x.processReceipt.cleanupStatus = 'FAIL';
    },
    (x) => {
      x.processReceipt.activeAfterCleanup = 1;
    },
    (x) => {
      x.testReceipt.testResults[0].assertionResults[0].failureMessages = ['Error: fixture.close failed'];
    },
    (x) => {
      x.testReceipt.testResults[0].message = 'afterAll failed';
    },
    (x) => {
      x.testReceipt.testResults[0].assertionResults[0].failureMessages.push('Error: another failure');
    },
  ];
  for (const mutate of mutations) {
    const x = resourceFailureFixture();
    mutate(x);
    assert.throws(() => validateSegment(x.record, x.part, x.identity, x.processReceipt, x.testReceipt));
  }
  const x = resourceFailureFixture();
  assert.throws(() => validateSegment(x.record, x.part, x.identity, x.processReceipt, x.testReceipt, 'Unhandled Rejection'));
});

test('adopted native baseline retains only the same proven A/R03 resource exception', async () => {
  const { ACCEPTED_SQLITE_BASE, validateSegment } = await import('./benchmark-core-chain.mjs');
  const x = resourceFailureFixture();
  x.identity.originalProductionBase = null;
  x.identity.acceptedSqliteBase = ACCEPTED_SQLITE_BASE;
  assert.equal(validateSegment(x.record, x.part, x.identity, x.processReceipt, x.testReceipt), true);
  assert.equal(x.record.status, 'FAILED');
  x.part.arm = 'B';
  assert.throws(() => validateSegment(x.record, x.part, x.identity, x.processReceipt, x.testReceipt));
  x.part.arm = 'A';
  x.identity.acceptedSqliteBase = 'unknown-native-build';
  assert.throws(() => validateSegment(x.record, x.part, x.identity, x.processReceipt, x.testReceipt));
});
