import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RECEIPT_SCHEMA_VERSION,
  STANDING_SCHEMA_VERSION,
  sha256Text,
  standingBlock,
  validateStandingSnapshot,
} from './f1-standing-lib.mjs';

const productCommit = '1'.repeat(40);
const blueprintCommit = '2'.repeat(40);
const baselinePath = '/design/concept-a-lumen-garden-refined.html';
const manifest = {
  schemaVersion: STANDING_SCHEMA_VERSION,
  standing: {
    slice: 'F1-11',
    designStatus: 'VERIFIED',
    implementationStatus: 'IMPLEMENTED',
    reviewStatus: 'REMEDIATED',
    mvpStatus: 'COMPLETE',
    webParityStatus: 'IMPLEMENTED_PENDING_USER_VISUAL_SIGNOFF',
    cutoverStatus: 'NOT_STARTED',
    releaseStatus: 'NOT_STARTED',
  },
  reviewedProductCommit: productCommit,
  evidenceTimestamp: '2026-08-09T02:00:00+08:00',
  gateReceipt: {
    id: 'f1-full-remediation-2026-08-09',
    executionRecord: 'docs/f1-execution-record.md',
    commands: ['pnpm test'],
  },
  activeDocuments: [
    { repository: 'product', path: 'README.md' },
    { repository: 'blueprint', path: 'README.md' },
  ],
  allowedProductPathsAfterReview: ['docs/f1-standing-receipt.json'],
  designBaseline: { path: baselinePath, sha256: '3'.repeat(64) },
};
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
const receipt = {
  schemaVersion: RECEIPT_SCHEMA_VERSION,
  blueprintCommit,
  blueprintManifestSha256: sha256Text(manifestText),
};

function validSnapshot() {
  const block = standingBlock(manifest);
  return {
    manifest: structuredClone(manifest),
    receipt: structuredClone(receipt),
    blueprintManifestSha256: receipt.blueprintManifestSha256,
    productHead: '4'.repeat(40),
    blueprintHead: blueprintCommit,
    reviewedProductCommit: productCommit,
    reviewedProductIsAncestor: true,
    productClean: true,
    blueprintClean: true,
    productPathsAfterReview: ['docs/f1-standing-receipt.json'],
    blueprintIntegrityValid: true,
    documentTexts: {
      'product:README.md': `# Product\n${block}\n`,
      'blueprint:README.md': `# Blueprint\n${block}\n`,
    },
    designBaselinePath: baselinePath,
    designBaselineSha256: '3'.repeat(64),
  };
}

test('accepts one exact manifest, receipt, document block and reviewed ancestor', () => {
  assert.deepEqual(validateStandingSnapshot(validSnapshot()), []);
});

for (const [name, mutate, expected] of [
  ['contradictory active prose', (value) => { value.documentTexts['product:README.md'] += 'F1_10_VERIFIED\n'; }, 'active contradiction'],
  ['stale F1-11 next prose', (value) => { value.documentTexts['product:README.md'] += 'F1-11 status: NEXT\n'; }, 'active contradiction'],
  ['duplicate standing block', (value) => { value.documentTexts['product:README.md'] += standingBlock(manifest); }, 'exactly one'],
  ['stale product commit', (value) => { value.reviewedProductCommit = '5'.repeat(40); }, 'reviewed product commit'],
  ['non-ancestor product commit', (value) => { value.reviewedProductIsAncestor = false; }, 'not an ancestor'],
  ['source changed after review', (value) => { value.productPathsAfterReview.push('apps/core/src/main.ts'); }, 'outside evidence boundary'],
  ['wrong blueprint commit', (value) => { value.blueprintHead = '6'.repeat(40); }, 'blueprint HEAD'],
  ['wrong manifest hash', (value) => { value.blueprintManifestSha256 = '7'.repeat(64); }, 'manifest bytes'],
  ['dirty product docs', (value) => { value.productClean = false; }, 'product worktree is dirty'],
  ['dirty blueprint docs', (value) => { value.blueprintClean = false; }, 'blueprint worktree is dirty'],
  ['broken blueprint integrity', (value) => { value.blueprintIntegrityValid = false; }, 'integrity'],
  ['changed design original', (value) => { value.designBaselineSha256 = '8'.repeat(64); }, 'original HTML digest changed'],
  ['unknown standing field', (value) => { value.manifest.standing.extra = 'fake-green'; }, 'manifest.standing: keys'],
]) {
  test(`rejects ${name}`, () => {
    const value = validSnapshot();
    mutate(value);
    assert.match(validateStandingSnapshot(value).join('\n'), new RegExp(expected));
  });
}

test('does not confuse an honest cutover status with an F1-11 implementation status', () => {
  const value = validSnapshot();
  value.documentTexts['product:README.md'] += 'F1-11 is implemented; cutoverStatus: NOT_STARTED\n';
  assert.deepEqual(validateStandingSnapshot(value), []);
});
