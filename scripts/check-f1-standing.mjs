import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStandingSnapshot } from './f1-standing-lib.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const blueprintRoot = resolve(repoRoot, '../Desktop/sapilume系统蓝图');
const manifestPath = resolve(blueprintRoot, '90-来源与完整性/f1-standing.json');
const receiptPath = resolve(repoRoot, 'docs/f1-standing-receipt.json');
const sumsPath = resolve(blueprintRoot, '90-来源与完整性/SHA256SUMS');

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', ...options }).trim();
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readProductEvidence(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    relativePath.startsWith('/') ||
    relativePath.split('/').includes('..')
  ) {
    return null;
  }
  try {
    return readFileSync(resolve(repoRoot, relativePath), 'utf8');
  } catch {
    return null;
  }
}

function verifyBlueprintIntegrity() {
  const failures = [];
  for (const line of readFileSync(sumsPath, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const match = /^([0-9a-f]{64})  \.\/(.+)$/.exec(line);
    if (match === null) {
      failures.push(`invalid SHA256SUMS line: ${line}`);
      continue;
    }
    const [, expected, relativePath] = match;
    try {
      if (sha256(resolve(blueprintRoot, relativePath)) !== expected) failures.push(relativePath);
    } catch {
      failures.push(relativePath);
    }
  }
  return failures;
}

const manifestText = readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(manifestText);
const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
const executionRecordText = readProductEvidence(manifest.gateReceipt?.executionRecord);
const gateReceiptText = readProductEvidence(manifest.gateReceipt?.receiptPath);
const documentTexts = Object.fromEntries(manifest.activeDocuments.map((document) => {
  const root = document.repository === 'product' ? repoRoot : blueprintRoot;
  return [`${document.repository}:${document.path}`, readFileSync(resolve(root, document.path), 'utf8')];
}));
const productHead = git(repoRoot, ['rev-parse', 'HEAD']);
const blueprintHead = git(blueprintRoot, ['rev-parse', 'HEAD']);
const reviewedProductCommit = git(repoRoot, ['rev-parse', manifest.reviewedProductCommit]);
let reviewedProductIsAncestor = true;
try {
  execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', reviewedProductCommit, productHead]);
} catch {
  reviewedProductIsAncestor = false;
}
const productPathsAfterReview = reviewedProductIsAncestor && reviewedProductCommit !== productHead
  ? git(repoRoot, ['diff', '--name-only', `${reviewedProductCommit}..${productHead}`]).split('\n').filter(Boolean)
  : [];
const designBaselinePath = manifest.designBaseline.path;
const integrityFailures = verifyBlueprintIntegrity();

const failures = validateStandingSnapshot({
  manifest,
  receipt,
  blueprintManifestSha256: createHash('sha256').update(manifestText).digest('hex'),
  productHead,
  blueprintHead,
  reviewedProductCommit,
  reviewedProductIsAncestor,
  productClean: git(repoRoot, ['status', '--porcelain']) === '',
  blueprintClean: git(blueprintRoot, ['status', '--porcelain']) === '',
  productPathsAfterReview,
  blueprintIntegrityValid: integrityFailures.length === 0,
  documentTexts,
  designBaselinePath,
  designBaselineSha256: sha256(designBaselinePath),
  executionRecordText,
  gateReceiptText,
});
if (integrityFailures.length > 0) {
  failures.push(`blueprint integrity mismatches: ${integrityFailures.join(', ')}`);
}
if (failures.length > 0) throw new Error(`F1 standing drift:\n${failures.join('\n')}`);

console.log(JSON.stringify({
  outcome: 'PASS',
  schemaVersion: manifest.schemaVersion,
  standing: manifest.standing,
  reviewedProductCommit,
  productHead,
  blueprintCommit: blueprintHead,
  blueprintManifestSha256: receipt.blueprintManifestSha256,
  gateReceipt: manifest.gateReceipt.id,
}, null, 2));
