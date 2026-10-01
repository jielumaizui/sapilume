import assert from 'node:assert/strict';
import test from 'node:test';

import { p6BaselineMatches } from './p2-standing-consistency-lib.mjs';

test('accepts the P6 baseline record only on its exact first-parent product and blueprint input', () => {
  const p5Candidate = 'a'.repeat(40);
  const parent = 'b'.repeat(40);
  const product = 'c'.repeat(40);
  const tree = 'd'.repeat(40);
  const blueprint = 'e'.repeat(40);
  const digest = 'f'.repeat(64);
  const baseline = {
    schemaVersion: 'sapilume.p6-execution.v1',
    status: 'P6_00_BASELINE_FROZEN',
    productExecutionRecord: 'docs/p6-execution-record.md',
    product_parent_commit: parent,
    product_commit: product,
    product_tree: tree,
    blueprint_input_commit: blueprint,
    product_execution_record_sha256: digest,
  };
  const manifest = { current_product_head: p5Candidate, p6_execution: baseline };
  const snapshot = {
    productHead: product,
    productFirstParent: (commit) => (commit === product ? parent : commit === parent ? p5Candidate : null),
    productTree: (commit) => (commit === product ? tree : null),
    isBlueprintAncestor: (commit) => commit === blueprint,
    productFileSha256: (commit, path) => (commit === product && path === baseline.productExecutionRecord ? digest : null),
    productCommitsSinceTested: (ancestor, descendant) =>
      ancestor === p5Candidate && descendant === product
        ? [
            { commit: parent, parentCount: 1 },
            { commit: product, parentCount: 1 },
          ]
        : [],
  };
  assert.equal(p6BaselineMatches(snapshot, manifest), true);
  assert.equal(p6BaselineMatches({ ...snapshot, productHead: parent }, manifest), false);
  assert.equal(p6BaselineMatches({ ...snapshot, isBlueprintAncestor: () => false }, manifest), false);
  assert.equal(p6BaselineMatches({ ...snapshot, productFileSha256: () => '0'.repeat(64) }, manifest), false);
  assert.equal(p6BaselineMatches({ ...snapshot, productCommitsSinceTested: () => [] }, manifest), false);
  assert.equal(p6BaselineMatches({ ...snapshot, productCommitsSinceTested: () => [{ commit: product, parentCount: 2 }] }, manifest), false);
});
