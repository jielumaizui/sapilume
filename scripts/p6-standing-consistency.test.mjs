import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalStandingFromManifest, currentStandingBlock, validateRestoreSchemaClassification } from './p2-standing-consistency-lib.mjs';
import { p6Summary, validateP6Execution } from './p6-standing-consistency-lib.mjs';

function fixture() {
  const order = ['00', '01', '02A', '02B', '03', '04', '05', '06', '07'];
  const baseline = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  const tree = 'c'.repeat(40);
  const blueprint = 'd'.repeat(40);
  const recordDigest = 'e'.repeat(64);
  const execution = {
    schemaVersion: 'sapilume.p6-execution.v2',
    baseline: { status: 'P6_00_BASELINE_FROZEN', product_commit: baseline },
    historical_p5_candidate: 'f'.repeat(40),
    productExecutionRecord: 'docs/p6-execution-record.md',
    local_slice_status: Object.fromEntries(order.map((slice) => [slice, ['00', '01'].includes(slice) ? 'IMPLEMENTED' : 'NOT_STARTED'])),
    migration_after_slice: Object.fromEntries(order.map((slice) => [slice, slice === '00' ? 52 : slice === '01' ? 53 : null])),
    local_slice_receipts: {
      '01': {
        product_parent_commit: baseline,
        resulting_product_commit: candidate,
        tested_product_tree: tree,
        blueprint_input_commit: blueprint,
        product_execution_record_sha256: recordDigest,
      },
    },
  };
  const manifest = {
    p6_execution: execution,
    current_product_head: candidate,
    current_slice: 'P6_01_IMPLEMENTED',
    next_slice: 'P6_02A_NOT_STARTED',
    migration: 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0053_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY',
    connector_contract: 'CONNECTOR_V15',
  };
  const snapshot = {
    productFirstParent: (commit) => (commit === candidate ? baseline : null),
    productTree: (commit) => (commit === candidate ? tree : null),
    isBlueprintAncestor: (commit) => commit === blueprint,
    productFileSha256: (commit, path) => (commit === candidate && path === execution.productExecutionRecord ? recordDigest : null),
  };
  return { execution, manifest, snapshot };
}

test('projects the first P6 consumer while leaving its parent and future migrations explicit', () => {
  const { execution, manifest } = fixture();
  assert.deepEqual(p6Summary(execution), {
    currentSlice: 'P6_01_IMPLEMENTED',
    nextSlice: 'P6_02A_NOT_STARTED',
    restoreSchemaVersion: 53,
    connectorVersion: 15,
  });
  assert.equal(canonicalStandingFromManifest(manifest), 'P6_01_IMPLEMENTED / P6_02A_NOT_STARTED / SAPILUME_GLOBAL_V1_0001_TO_0053 / CONNECTOR_V15');
  assert.equal(currentStandingBlock(manifest).schemaVersion, 'sapilume.current-standing.v9');
  execution.local_slice_status['03'] = 'IMPLEMENTED';
  assert.equal(p6Summary(execution), null);
  execution.local_slice_status['03'] = 'NOT_STARTED';
  execution.migration_after_slice['02A'] = 54;
  assert.equal(p6Summary(execution), null);
});

test('rejects a borrowed tree, record, blueprint, parent or current candidate', () => {
  const { execution, manifest, snapshot } = fixture();
  const validate = (input = snapshot, status = manifest) => validateP6Execution(input, status, p6Summary(execution), 53, 15, () => []);
  assert.deepEqual(validate(), []);
  for (const changed of [
    { ...snapshot, productFirstParent: () => null },
    { ...snapshot, productTree: () => '0'.repeat(40) },
    { ...snapshot, isBlueprintAncestor: () => false },
    { ...snapshot, productFileSha256: () => '0'.repeat(64) },
  ])
    assert.ok(validate(changed).length > 0);
  assert.ok(validate(snapshot, { ...manifest, current_product_head: execution.baseline.product_commit }).length > 0);
});

test('keeps closure engineering separate from external evidence', () => {
  const { execution } = fixture();
  for (const slice of Object.keys(execution.local_slice_status)) {
    execution.local_slice_status[slice] = 'IMPLEMENTED';
    execution.migration_after_slice[slice] = slice === '00' ? 52 : 53;
  }
  assert.deepEqual(p6Summary(execution), {
    currentSlice: 'P6_LOCAL_IMPLEMENTED',
    nextSlice: 'P6_EXTERNAL_EVIDENCE_IN_PROGRESS',
    restoreSchemaVersion: 53,
    connectorVersion: 16,
  });
});

test('binds post-implementation repairs without rewriting historical slice receipts or borrowing evidence', () => {
  const { execution, manifest, snapshot } = fixture();
  const parents = new Map();
  const changes = new Map();
  let previous = execution.baseline.product_commit;
  for (const [index, slice] of Object.keys(execution.local_slice_status).entries()) {
    if (slice === '00') continue;
    const commit = String(index).repeat(40);
    parents.set(commit, previous);
    execution.local_slice_status[slice] = 'IMPLEMENTED';
    execution.migration_after_slice[slice] = 53;
    execution.local_slice_receipts[slice] = {
      ...execution.local_slice_receipts['01'],
      product_parent_commit: previous,
      resulting_product_commit: commit,
    };
    previous = commit;
  }
  const historical = JSON.stringify(execution.local_slice_receipts);
  const documentation = '9'.repeat(40);
  const repaired = 'b'.repeat(40);
  const receipt = execution.local_slice_receipts['07'];
  parents.set(documentation, previous);
  parents.set(repaired, documentation);
  changes.set(`${previous}:${documentation}`, [{ commit: documentation, parentCount: 1, paths: [execution.productExecutionRecord] }]);
  changes.set(`${documentation}:${repaired}`, [{ commit: repaired, parentCount: 1, paths: ['src/owner.ts', execution.productExecutionRecord] }]);
  Object.assign(snapshot, {
    productFirstParent: (commit) => parents.get(commit) ?? null,
    productTree: () => receipt.tested_product_tree,
    productFileSha256: () => receipt.product_execution_record_sha256,
    productFileText: (commit) => (commit === documentation ? 'Historical record\nPlatform result\n' : 'Historical record\n'),
    productCommitsSinceTested: (ancestor, descendant) => changes.get(`${ancestor}:${descendant}`) ?? [],
  });
  Object.assign(manifest, { current_product_head: repaired, current_slice: 'P6_LOCAL_IMPLEMENTED', next_slice: 'P6_EXTERNAL_EVIDENCE_IN_PROGRESS' });
  const repair = {
    product_parent_commit: documentation,
    resulting_product_commit: repaired,
    product_tree: receipt.tested_product_tree,
    blueprint_input_commit: receipt.blueprint_input_commit,
    product_execution_record_sha256: receipt.product_execution_record_sha256,
  };
  const validate = (input = snapshot) => validateP6Execution(input, manifest, p6Summary(execution), 53, 16, () => []);
  assert.match(validate().join('\n'), /current product candidate/u);
  execution.repair_candidates = [repair];
  assert.deepEqual(validate(), []);
  assert.equal(JSON.stringify(execution.local_slice_receipts), historical);
  const historicalMigrations = JSON.stringify(execution.migration_after_slice);
  repair.migration_version = 54;
  assert.equal(p6Summary(execution).restoreSchemaVersion, 54);
  assert.match(validate().join('\n'), /active migrations do not match/u);
  assert.deepEqual(
    validateP6Execution(snapshot, manifest, p6Summary(execution), 54, 16, () => []),
    [],
  );
  repair.connector_version = 17;
  assert.equal(p6Summary(execution).connectorVersion, 17);
  assert.deepEqual(
    validateP6Execution(snapshot, manifest, p6Summary(execution), 54, 17, () => []),
    [],
  );
  assert.match(validateP6Execution(snapshot, manifest, p6Summary(execution), 54, 16, () => []).join('\n'), /connector contract does not match/u);
  for (const invalid of [15, 16.5, null, '17']) {
    repair.connector_version = invalid;
    assert.equal(p6Summary(execution), null);
  }
  delete repair.connector_version;
  assert.equal(JSON.stringify(execution.migration_after_slice), historicalMigrations);
  assert.equal(JSON.stringify(execution.local_slice_receipts), historical);
  for (const invalid of [52, 53.5, null, '54']) {
    repair.migration_version = invalid;
    assert.equal(p6Summary(execution), null);
    assert.ok(validate().length > 0);
  }
  delete repair.migration_version;
  const nextRepair = 'c'.repeat(40);
  parents.set(nextRepair, repaired);
  changes.set(`${repaired}:${nextRepair}`, [{ commit: nextRepair, parentCount: 1, paths: ['src/owner.ts'] }]);
  execution.repair_candidates.push({ ...repair, product_parent_commit: repaired, resulting_product_commit: nextRepair });
  manifest.current_product_head = nextRepair;
  assert.deepEqual(validate(), []);
  repair.migration_version = 55;
  execution.repair_candidates[1].migration_version = 54;
  assert.equal(p6Summary(execution), null);
  delete repair.migration_version;
  delete execution.repair_candidates[1].migration_version;
  repair.connector_version = 17;
  execution.repair_candidates[1].connector_version = 18;
  assert.equal(p6Summary(execution).connectorVersion, 18);
  execution.repair_candidates[1].connector_version = 16;
  assert.equal(p6Summary(execution), null);
  delete repair.connector_version;
  delete execution.repair_candidates[1].connector_version;
  execution.repair_candidates.reverse();
  assert.ok(validate().length > 0);
  manifest.current_product_head = repaired;
  for (const changed of [
    { product_parent_commit: previous },
    { product_tree: '0'.repeat(40) },
    { blueprint_input_commit: '0'.repeat(40) },
    { product_execution_record_sha256: '0'.repeat(64) },
    { resulting_product_commit: documentation },
  ]) {
    execution.repair_candidates = [{ ...repair, ...changed }];
    assert.ok(validate().length > 0);
  }
  execution.repair_candidates = [repair];
  assert.ok(validate({ ...snapshot, productFileText: () => 'rewritten history' }).length > 0);
  changes.set(`${previous}:${documentation}`, [{ commit: documentation, parentCount: 1, paths: ['src/owner.ts'] }]);
  assert.ok(validate().length > 0);
  changes.set(`${previous}:${documentation}`, [{ commit: documentation, parentCount: 1, paths: [execution.productExecutionRecord] }]);
  changes.set(`${documentation}:${repaired}`, [{ commit: repaired, parentCount: 2, paths: ['src/owner.ts'] }]);
  assert.ok(validate().length > 0);
  // Consolidation preserves the main history as first parent and the previous
  // standing candidate as second parent; it never borrows single-parent receipts.
  const mainParent = '0'.repeat(40);
  const consolidation = {
    ...repair,
    kind: 'REVIEWED_BRANCH_CONSOLIDATION',
    product_parent_commit: previous,
    main_parent_commit: mainParent,
  };
  execution.repair_candidates = [consolidation];
  const merged = {
    ...snapshot,
    productParents: () => [mainParent, previous],
    productFirstParent: (commit) => (commit === repaired ? mainParent : (parents.get(commit) ?? null)),
  };
  assert.deepEqual(validate(merged), []);
  for (const invalidParents of [[], [mainParent], [previous, mainParent], [mainParent, documentation], [mainParent, previous, documentation]]) {
    assert.ok(validate({ ...merged, productParents: () => invalidParents }).length > 0);
  }
  for (const changed of [
    { main_parent_commit: previous },
    { main_parent_commit: 'invalid' },
    { product_parent_commit: documentation },
    { product_tree: '0'.repeat(40) },
    { blueprint_input_commit: '0'.repeat(40) },
    { product_execution_record_sha256: '0'.repeat(64) },
    { kind: 'UNREVIEWED_MERGE' },
  ]) {
    execution.repair_candidates = [{ ...consolidation, ...changed }];
    assert.ok(validate(merged).length > 0);
  }
  execution.repair_candidates = [consolidation];
  assert.ok(validate({ ...merged, productParents: undefined }).length > 0);
  assert.equal(JSON.stringify(execution.local_slice_receipts), historical);
  execution.repair_candidates = {};
  assert.ok(validate().length > 0);
});

test('checks inherited schema and the P6 addendum in their actual categories', () => {
  const inherited = [
    '`SEED_FROM_CURRENT_BUILD` exact objects：',
    '`TARGET_EPHEMERAL_BOOTSTRAP` exact object',
    '`RESTORE` exact objects： `old_source`',
    '`BLOCK_IF_NONEMPTY` exact objects',
    '`REBUILD` exact objects',
    '`DISCARD_AS_DEVICE_LOCAL` exact objects',
    '当前最终schema没有view',
  ].join('\n');
  const addendum = inherited.replace('`old_source`', '`generated_source`');
  const binding = {
    expectedSha256: 'a'.repeat(64),
    sha256: 'a'.repeat(64),
    registry: {
      schema: 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1',
      schemaVersion: 53,
      objects: [
        { objectName: 'old_source', category: 'RESTORE' },
        { objectName: 'generated_source', category: 'RESTORE' },
      ],
    },
    design: [inherited, addendum],
  };
  assert.deepEqual(validateRestoreSchemaClassification(binding, 53), []);
  assert.ok(validateRestoreSchemaClassification({ ...binding, design: inherited }, 53).length > 0);
  assert.ok(validateRestoreSchemaClassification({ ...binding, design: [inherited, addendum.replace('`RESTORE` exact objects：', 'missing')] }, 53).length > 0);
});
