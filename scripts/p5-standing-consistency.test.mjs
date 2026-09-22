import assert from 'node:assert/strict';
import test from 'node:test';

import { p5Summary, validateP5Execution } from './p5-standing-consistency-lib.mjs';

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
  for (const logicalId of ['P5-M7', 'P5-M8']) migrations[logicalId] = { status: 'PENDING', version: null, slice: null, covered_by: null };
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
  return { execution, manifest, parents, trees, errors };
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
