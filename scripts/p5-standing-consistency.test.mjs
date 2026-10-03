import assert from 'node:assert/strict';
import test from 'node:test';

import { productDocumentationDescendant, p5Summary, validateP5Execution } from './p5-standing-consistency-lib.mjs';

test('current P5 document headers project the platform track and blueprint candidate', () => {
  const { manifest, snapshot, errors } = p506aFixture();
  snapshot.currentDocuments = {
    productReadme: '> 当前P5-09平台轨状态：`NOT_STARTED`',
    blueprintReadme: `> 当前产品行为候选为\`${manifest.current_product_head}\`；当前P5-09平台轨状态：\`NOT_STARTED\``,
  };
  assert.deepEqual(errors(), []);
  snapshot.currentDocuments.productReadme = '> 当前P5-09平台轨状态：`IN_PROGRESS`';
  assert.match(errors().join('\n'), /productReadme current platform summary does not match the manifest/u);
  snapshot.currentDocuments.productReadme = '> 当前P5-09平台轨状态：`NOT_STARTED`';
  snapshot.currentDocuments.blueprintReadme = '> 当前产品行为候选为`old-candidate`；当前P5-09平台轨状态：`NOT_STARTED`';
  assert.match(errors().join('\n'), /blueprintReadme current candidate summary does not match the manifest/u);
});

function p506aFixture() {
  const blueprint = 'b'.repeat(40);
  const parentProduct = '1'.repeat(40);
  const p4Product = 'a'.repeat(40);
  const digest = 'f'.repeat(64);
  const parents = new Map();
  const trees = new Map([[parentProduct, 'c'.repeat(40)]]);
  const receipts = {};
  const migrations = {};
  const after = { '00': 42, '07': null, '08': null };
  let parent = parentProduct;
  for (const [index, key] of ['01', '02', '03', '04', '05', '06A'].entries()) {
    const commit = String(index + 2).repeat(40);
    receipts[key] = {
      parent_product_commit: parent,
      resulting_product_commit: commit,
      tested_product_tree: commit,
      blueprint_input_commit: blueprint,
      product_execution_record_sha256: digest,
    };
    parents.set(commit, parent);
    trees.set(commit, commit);
    migrations[`P5-M${index + 1}`] = {
      status: 'APPLIED',
      version: 43 + index,
      slice: key === '06A' ? '06' : key,
      covered_by: null,
    };
    after[key === '06A' ? '06' : key] = 43 + index;
    parent = commit;
  }
  for (const logicalId of ['P5-M7', 'P5-M8', 'P5-M9', 'P5-M10']) migrations[logicalId] = { status: 'PENDING', version: null, slice: null, covered_by: null };
  const execution = {
    schemaVersion: 'sapilume.p5-execution.v1',
    entry_gate: { disposition: 'SUPERSEDED_BY_USER', p4_candidate_product_commit: p4Product, p4_candidate_product_tree: 'd'.repeat(40) },
    baseline: {
      product_parent_commit: parentProduct,
      product_parent_tree: trees.get(parentProduct),
      blueprint_input_commit: blueprint,
      provider_snapshot_sha256: 'e'.repeat(64),
    },
    local_slice_status: Object.fromEntries(
      ['00', '01', '02', '03', '04', '05', '06', '07', '08', '09'].map((slice) => [
        slice,
        slice === '06' ? 'IN_PROGRESS' : Number(slice) < 6 ? 'IMPLEMENTED' : 'NOT_STARTED',
      ]),
    ),
    local_slice_receipts: receipts,
    migration_version_by_logical_id: migrations,
    migration_after_slice: after,
    connector_contract: 'CONNECTOR_V15',
    restoreSchemaClassificationSha256: digest,
    productExecutionRecord: 'docs/p5-execution-record.md',
    p5_09_tracks: Object.fromEntries(
      ['platform', 'synthetic_remote', 'real_remote', 'real_user'].map((track) => [
        track,
        { status: 'NOT_STARTED', tested_product_commit: null, tested_product_tree: null, blueprint_input_commit: null, evidence_refs: [] },
      ]),
    ),
  };
  const manifest = {
    p5_execution: execution,
    p4_execution: { platform_validation: { testedProductCommit: p4Product, testedProductTree: 'd'.repeat(40) } },
    current_product_head: parent,
    current_slice: 'P5_06_IN_PROGRESS',
    next_slice: 'P5_07_NOT_STARTED',
  };
  const snapshot = {
    productTree: (commit) => trees.get(commit) ?? null,
    productFirstParent: (commit) => parents.get(commit) ?? null,
    productFileSha256: (commit, path) => (parents.has(commit) && path === execution.productExecutionRecord ? digest : null),
    isBlueprintAncestor: (commit) => commit === blueprint,
    restoreSchemaClassification: {},
  };
  const errors = () => validateP5Execution(snapshot, manifest, p5Summary(execution), 48, 15, () => []);
  return { execution, manifest, parents, trees, snapshot, errors };
}

test('P5-08 repair candidate keeps actual first-parent provenance and rejects a borrowed platform candidate', () => {
  const { execution, manifest, parents, trees, snapshot, errors } = p506aFixture();
  let parent = execution.local_slice_receipts['06A'].resulting_product_commit;
  for (const [slice, commit, version] of [
    ['06', '8'.repeat(40), 48],
    ['07', '9'.repeat(40), 49],
    ['08', 'a'.repeat(40), 50],
  ]) {
    execution.local_slice_receipts[slice] = {
      parent_product_commit: parent,
      resulting_product_commit: commit,
      tested_product_tree: commit,
      blueprint_input_commit: execution.baseline.blueprint_input_commit,
      product_execution_record_sha256: 'f'.repeat(64),
    };
    parents.set(commit, parent);
    trees.set(commit, commit);
    execution.local_slice_status[slice] = 'IMPLEMENTED';
    execution.migration_after_slice[slice] = version;
    parent = commit;
  }
  for (const [id, version, slice] of [
    ['P5-M7', 49, '07'],
    ['P5-M8', 50, '08'],
  ]) {
    execution.migration_version_by_logical_id[id] = { status: 'APPLIED', version, slice, covered_by: null };
  }
  manifest.current_product_head = parent;
  manifest.current_slice = 'P5_LOCAL_IMPLEMENTED';
  manifest.next_slice = 'P5_09_NOT_STARTED';
  assert.deepEqual(
    validateP5Execution(snapshot, manifest, p5Summary(execution), 50, 15, () => []),
    [],
  );

  const repaired = 'c'.repeat(40);
  execution.local_slice_receipts['08'] = {
    ...execution.local_slice_receipts['08'],
    parent_product_commit: parent,
    resulting_product_commit: repaired,
    tested_product_tree: repaired,
  };
  parents.set(repaired, parent);
  trees.set(repaired, repaired);
  manifest.current_product_head = repaired;
  snapshot.productCommitsSinceTested = () => [{ commit: parent, parentCount: 1 }];
  assert.deepEqual(
    validateP5Execution(snapshot, manifest, p5Summary(execution), 50, 15, () => []),
    [],
  );
  snapshot.productCommitsSinceTested = () => [{ commit: parent, parentCount: 2 }];
  assert.match(errors().join('\n'), /P5-08 parent does not continue the prior slice/u);
  snapshot.productCommitsSinceTested = () => [{ commit: parent, parentCount: 1 }];
  snapshot.p5EvidenceExists = () => true;
  execution.p5_09_tracks.platform = {
    status: 'IN_PROGRESS',
    tested_product_commit: parent,
    tested_product_tree: parent,
    blueprint_input_commit: execution.baseline.blueprint_input_commit,
    evidence_refs: ['04-P5执行证据/P5-09/mac-run.txt'],
  };
  execution.local_slice_status['09'] = 'IN_PROGRESS';
  manifest.next_slice = 'P5_09_IN_PROGRESS';
  assert.match(
    validateP5Execution(snapshot, manifest, p5Summary(execution), 50, 15, () => []).join('\n'),
    /P5-09 platform must use the current P5-09 candidate/u,
  );
  execution.p5_09_tracks.platform.tested_product_commit = repaired;
  execution.p5_09_tracks.platform.tested_product_tree = repaired;
  assert.doesNotMatch(errors().join('\n'), /P5-09 platform|current_product_head/u);

  const platformRepair = 'd'.repeat(40);
  parents.set(platformRepair, repaired);
  trees.set(platformRepair, platformRepair);
  snapshot.productCommitsSinceTested = () => [{ commit: platformRepair, parentCount: 1 }];
  manifest.current_product_head = platformRepair;
  execution.p5_09_tracks.platform.tested_product_commit = platformRepair;
  execution.p5_09_tracks.platform.tested_product_tree = platformRepair;
  assert.doesNotMatch(errors().join('\n'), /P5-09 platform|current_product_head/u);
  parents.set(platformRepair, parent);
  assert.match(errors().join('\n'), /current_product_head does not continue the latest P5 local result/u);
  parents.set(platformRepair, repaired);
  execution.migration_version_by_logical_id['P5-M9'] = { status: 'APPLIED', version: 51, slice: '09', covered_by: null };
  assert.equal(execution.migration_after_slice['08'], 50);
  assert.equal(p5Summary(execution).restoreSchemaVersion, 51);
  snapshot.productCommitsSinceTested = (ancestor, descendant) =>
    descendant === parent ? [{ commit: parent, parentCount: 1 }] : [{ commit: platformRepair, parentCount: 1 }];
  assert.deepEqual(
    validateP5Execution(snapshot, manifest, p5Summary(execution), 51, 15, () => []),
    [],
  );
  execution.migration_version_by_logical_id['P5-M9'].slice = '08';
  assert.match(validateP5Execution(snapshot, manifest, p5Summary(execution), 51, 15, () => []).join('\n'), /P5-M9 applied migration slice is invalid/u);
  execution.migration_version_by_logical_id['P5-M9'].slice = '09';
  execution.migration_version_by_logical_id['P5-M10'] = { status: 'APPLIED', version: 52, slice: '09', covered_by: null };
  assert.equal(p5Summary(execution).restoreSchemaVersion, 52);
  assert.deepEqual(
    validateP5Execution(snapshot, manifest, p5Summary(execution), 52, 15, () => []),
    [],
  );
  execution.migration_version_by_logical_id['P5-M10'].slice = '08';
  assert.match(validateP5Execution(snapshot, manifest, p5Summary(execution), 52, 15, () => []).join('\n'), /P5-M10 applied migration slice is invalid/u);
});

for (const path of ['docs/p5-execution-record.md', 'docs/p6-execution-record.md']) {
  test(`docs-only ${path} run and result commits cannot rewrite the candidate or hide source changes`, () => {
    const candidate = 'a'.repeat(40);
    const header = 'b'.repeat(40);
    const result = 'c'.repeat(40);
    const commits = [
      { commit: header, parentCount: 1, paths: [path] },
      { commit: result, parentCount: 1, paths: [path] },
    ];
    const records = new Map([
      [candidate, 'candidate\n'],
      [header, 'candidate\nrun header\n'],
      [result, 'candidate\nrun header\nresult\n'],
    ]);
    const snapshot = {
      productHead: result,
      productCommitsSinceTested: () => commits,
      productFirstParent: (commit) => (commit === header ? candidate : commit === result ? header : null),
      productFileText: (commit) => records.get(commit),
    };
    assert.equal(productDocumentationDescendant(snapshot, candidate, path), true);
    const otherRecord = path === 'docs/p5-execution-record.md' ? 'docs/p6-execution-record.md' : 'docs/p5-execution-record.md';
    assert.equal(productDocumentationDescendant(snapshot, candidate, otherRecord), false);
    assert.equal(productDocumentationDescendant({ ...snapshot, productHead: candidate }, candidate, 'docs/unknown.md'), false);
    commits[1].paths = ['apps/core/src/main.ts'];
    assert.equal(productDocumentationDescendant(snapshot, candidate, path), false);
    commits[1].paths = [path];
    records.set(result, 'rewritten\n');
    assert.equal(productDocumentationDescendant(snapshot, candidate, path), false);
    records.set(result, 'candidate\nrun header\nresult\n');
    commits[1].parentCount = 2;
    assert.equal(productDocumentationDescendant(snapshot, candidate, path), false);

    snapshot.productHead = header;
    commits.pop();
    commits[0].paths = ['README.md'];
    const standing = '> 当前执行投影：`A`\n<!-- SAPILUME_CURRENT_STANDING_BEGIN -->\n{}\n<!-- SAPILUME_CURRENT_STANDING_END -->\nunchanged guidance\n';
    snapshot.productFileText = (commit) => (commit === candidate ? standing : standing.replace('`A`', '`B`'));
    assert.equal(productDocumentationDescendant(snapshot, candidate, path), true);
    snapshot.productFileText = (commit) => (commit === candidate ? standing : `${standing}extra guidance\n`);
    assert.equal(productDocumentationDescendant(snapshot, candidate, path), false);
  });
}

test('P5-06A records migration 0048 and its direct product commit without closing parent P5-06', () => {
  const { execution, manifest, parents, errors } = p506aFixture();
  assert.deepEqual(p5Summary(execution), {
    currentSlice: 'P5_06_IN_PROGRESS',
    nextSlice: 'P5_07_NOT_STARTED',
    restoreSchemaVersion: 48,
  });
  assert.deepEqual(errors(), []);

  const receipt = execution.local_slice_receipts['06A'];
  receipt.parent_product_commit = execution.baseline.product_parent_commit;
  assert.match(errors().join('\n'), /P5-06A parent does not continue/u);
  receipt.parent_product_commit = parents.get(manifest.current_product_head);
  delete execution.local_slice_receipts['06A'];
  assert.match(errors().join('\n'), /P5-M6 terminates in unfinished slice 06/u);
});

test('P5-06 completion must continue the recorded 06A commit rather than skip it', () => {
  const { execution, manifest, parents, trees, errors } = p506aFixture();
  const parent = manifest.current_product_head;
  const commit = '8'.repeat(40);
  execution.local_slice_status['06'] = 'IMPLEMENTED';
  execution.local_slice_receipts['06'] = {
    ...execution.local_slice_receipts['06A'],
    parent_product_commit: parent,
    resulting_product_commit: commit,
    tested_product_tree: commit,
  };
  manifest.current_product_head = commit;
  manifest.current_slice = 'P5_06_IMPLEMENTED';
  parents.set(commit, parent);
  trees.set(commit, commit);
  assert.deepEqual(errors(), []);

  execution.local_slice_receipts['06'].parent_product_commit = execution.local_slice_receipts['05'].resulting_product_commit;
  assert.match(errors().join('\n'), /P5-06 parent does not continue/u);
});
