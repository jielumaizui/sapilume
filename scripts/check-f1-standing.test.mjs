import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GATE_RECEIPT_SCHEMA_VERSION,
  PINNED_PRODUCT_ARTIFACT_PATHS,
  RECEIPT_SCHEMA_VERSION,
  REQUIRED_GATE_COMMANDS,
  STANDING_SCHEMA_VERSION,
  sha256Text,
  standingBlock,
  validateStandingSnapshot,
} from './f1-standing-lib.mjs';

const productCommit = '1'.repeat(40);
const blueprintCommit = '2'.repeat(40);
const baselinePath = '/design/concept-a-lumen-garden-refined.html';
const gateEvidence = {
  schemaVersion: GATE_RECEIPT_SCHEMA_VERSION,
  id: 'f1-full-remediation-2026-08-09',
  reviewedProductCommit: productCommit,
  executedAt: '2026-08-09T01:59:00+08:00',
  commands: REQUIRED_GATE_COMMANDS.map((command) => ({
    command,
    outcome: 'PASS',
    evidence: `verified ${command}`,
  })),
};

function makeManifest() {
  const value = {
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
      id: gateEvidence.id,
      executionRecord: 'docs/f1-execution-record.md',
      executionRecordSha256: '',
      receiptPath: 'docs/f1-gate-receipt.json',
      receiptSha256: '',
      requiredCommands: [...REQUIRED_GATE_COMMANDS],
    },
    activeDocuments: [
      { repository: 'product', path: 'README.md' },
      { repository: 'product', path: 'docs/f1-execution-record.md' },
      { repository: 'blueprint', path: 'README.md' },
    ],
    allowedProductPathsAfterReview: [
      'README.md',
      'docs/f1-execution-record.md',
      'docs/f1-gate-receipt.json',
      'docs/f1-standing-receipt.json',
      ...PINNED_PRODUCT_ARTIFACT_PATHS,
    ],
    pinnedProductArtifactsAfterReview: Object.fromEntries(
      PINNED_PRODUCT_ARTIFACT_PATHS.map((path, index) => [path, (index + 10).toString(16).repeat(64)]),
    ),
    designBaseline: { path: baselinePath, sha256: '3'.repeat(64) },
  };
  const executionRecordText = `# Execution\n${standingBlock(value)}\n`;
  const gateReceiptText = `${JSON.stringify(gateEvidence, null, 2)}\n`;
  value.gateReceipt.executionRecordSha256 = sha256Text(executionRecordText);
  value.gateReceipt.receiptSha256 = sha256Text(gateReceiptText);
  return { value, executionRecordText, gateReceiptText };
}

const built = makeManifest();
const manifest = built.value;
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
const receipt = {
  schemaVersion: RECEIPT_SCHEMA_VERSION,
  blueprintCommit,
  blueprintManifestSha256: sha256Text(manifestText),
};

function validSnapshot() {
  const value = structuredClone(manifest);
  const block = standingBlock(value);
  return {
    manifest: value,
    receipt: structuredClone(receipt),
    blueprintManifestSha256: receipt.blueprintManifestSha256,
    productHead: '4'.repeat(40),
    blueprintHead: blueprintCommit,
    receiptBlueprintIsAncestor: true,
    receiptBlueprintIsHandoff: true,
    reviewedProductCommit: productCommit,
    reviewedProductIsAncestor: true,
    productClean: true,
    blueprintClean: true,
    productPathsAfterReview: [...value.allowedProductPathsAfterReview],
    productArtifactSha256s: structuredClone(value.pinnedProductArtifactsAfterReview),
    blueprintIntegrityValid: true,
    gcsCutoverScript: 'node --test scripts/check-global-cognition-cutover.test.mjs && node scripts/check-global-cognition-cutover.mjs',
    documentTexts: {
      'product:README.md': `# Product\n${block}\n`,
      'product:docs/f1-execution-record.md': built.executionRecordText,
      'blueprint:README.md': `# Blueprint\n${block}\n`,
    },
    designBaselinePath: baselinePath,
    designBaselineSha256: '3'.repeat(64),
    executionRecordText: built.executionRecordText,
    gateReceiptText: built.gateReceiptText,
  };
}

function replaceGateReceipt(value, mutate) {
  const parsed = JSON.parse(value.gateReceiptText);
  mutate(parsed);
  value.gateReceiptText = `${JSON.stringify(parsed, null, 2)}\n`;
  value.manifest.gateReceipt.receiptSha256 = sha256Text(value.gateReceiptText);
}

test('accepts one exact manifest, hashed gate evidence, document block and reviewed ancestor', () => {
  assert.deepEqual(validateStandingSnapshot(validSnapshot()), []);
});

for (const [name, mutate, expected] of [
  ['contradictory active prose', (value) => { value.documentTexts['product:README.md'] += 'F1_10_VERIFIED\n'; }, 'active contradiction'],
  ['stale F1-11 next prose', (value) => { value.documentTexts['product:README.md'] += 'F1-11 status: NEXT\n'; }, 'active contradiction'],
  ['duplicate standing block', (value) => { value.documentTexts['product:README.md'] += standingBlock(manifest); }, 'exactly one'],
  ['stale product commit', (value) => { value.reviewedProductCommit = '5'.repeat(40); }, 'reviewed product commit'],
  ['non-ancestor product commit', (value) => { value.reviewedProductIsAncestor = false; }, 'not an ancestor'],
  ['source changed after review', (value) => { value.productPathsAfterReview.push('apps/core/src/main.ts'); }, 'outside evidence boundary'],
  ['pinned verifier changed', (value) => { value.productArtifactSha256s['scripts/check-global-cognition-cutover.mjs'] = 'b'.repeat(64); }, 'pinned post-review product artifact changed'],
  ['non-ancestor receipt blueprint commit', (value) => { value.receiptBlueprintIsAncestor = false; }, 'receipt blueprint commit'],
  ['descendant receipt replacing the unique handoff', (value) => { value.receiptBlueprintIsHandoff = false; }, 'unique first-parent handoff'],
  ['empty pinned trust set', (value) => { value.manifest.pinnedProductArtifactsAfterReview = {}; value.productArtifactSha256s = {}; }, 'exact six-artifact trust set'],
  ['missing pinned verifier', (value) => { delete value.manifest.pinnedProductArtifactsAfterReview['scripts/check-global-cognition-cutover.mjs']; }, 'exact six-artifact trust set'],
  ['echo-pass GCS wrapper', (value) => { value.gcsCutoverScript = 'echo pass'; }, 'independent F1 standing bootstrap'],
  ['wrong manifest hash', (value) => { value.blueprintManifestSha256 = '7'.repeat(64); }, 'manifest bytes'],
  ['dirty product docs', (value) => { value.productClean = false; }, 'product worktree is dirty'],
  ['dirty blueprint docs', (value) => { value.blueprintClean = false; }, 'blueprint worktree is dirty'],
  ['broken blueprint integrity', (value) => { value.blueprintIntegrityValid = false; }, 'integrity'],
  ['changed design original', (value) => { value.designBaselineSha256 = '8'.repeat(64); }, 'original HTML digest changed'],
  ['unknown standing field', (value) => { value.manifest.standing.extra = 'fake-green'; }, 'manifest.standing: keys'],
  ['missing execution record', (value) => { value.executionRecordText = null; }, 'file missing or unreadable'],
  ['tampered execution record', (value) => { value.executionRecordText += 'tampered\n'; }, 'sha256 does not match'],
  ['missing gate receipt', (value) => { value.gateReceiptText = null; }, 'file missing or unreadable'],
  ['tampered gate receipt', (value) => { value.gateReceiptText += ' '; }, 'sha256 does not match'],
  ['unsafe execution path', (value) => { value.manifest.gateReceipt.executionRecord = '../pass.md'; }, 'safe product-relative path'],
  ['invented command set', (value) => { value.manifest.gateReceipt.requiredCommands = ['echo pass']; }, 'exact required command set'],
  ['echo-pass gate evidence', (value) => replaceGateReceipt(value, (gate) => { gate.commands[0].command = 'echo pass'; }), 'exact required command set'],
  ['failed gate command', (value) => replaceGateReceipt(value, (gate) => { gate.commands[1].outcome = 'FAIL'; }), 'PASS required'],
  ['empty gate evidence', (value) => replaceGateReceipt(value, (gate) => { gate.commands[2].evidence = ''; }), 'non-empty string'],
  ['stale gate commit', (value) => replaceGateReceipt(value, (gate) => { gate.reviewedProductCommit = '9'.repeat(40); }), 'does not match reviewed product commit'],
  ['extra gate command', (value) => replaceGateReceipt(value, (gate) => { gate.commands.push({ command: 'echo pass', outcome: 'PASS', evidence: 'fake' }); }), 'exact required command set'],
  ['duplicate gate command', (value) => replaceGateReceipt(value, (gate) => { gate.commands[1] = structuredClone(gate.commands[0]); }), 'exact required command set'],
  ['wrong gate id', (value) => replaceGateReceipt(value, (gate) => { gate.id = 'other'; }), 'does not match manifest'],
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
