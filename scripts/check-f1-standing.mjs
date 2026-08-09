import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { F1_GCS_HANDOFF_PARENT_COMMIT, validateStandingSnapshot } from './f1-standing-lib.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const blueprintRoot = resolve(repoRoot, '../Desktop/sapilume系统蓝图');
const treeEntryCache = new Map();
function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', ...options }).trim();
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function isSafePath(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.split('/').includes('..');
}

function readContainedRegularFile(root, path) {
  if (!isSafePath(path)) throw new Error(`unsafe worktree path: ${String(path)}`);
  const rootPath = realpathSync(root);
  const candidate = resolve(rootPath, path);
  if (!lstatSync(candidate).isFile()) throw new Error(`worktree path is not a regular file: ${path}`);
  const target = realpathSync(candidate);
  if (!target.startsWith(`${rootPath}/`)) throw new Error(`worktree path escapes repository: ${path}`);
  return readFileSync(target);
}

function treeEntries(root, commit) {
  const key = `${root}\0${commit}`;
  const cached = treeEntryCache.get(key);
  if (cached !== undefined) return cached;
  const output = execFileSync('git', ['-C', root, '-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', commit]);
  const entries = output.toString('utf8').split('\0').filter(Boolean).map((entry) => {
    const [metadata, path] = entry.split('\t');
    const [mode, type] = metadata.split(' ');
    return { mode, type, path };
  });
  treeEntryCache.set(key, entries);
  return entries;
}

function gitBlob(root, commit, path) {
  if (!isSafePath(path)) throw new Error(`unsafe git blob path: ${String(path)}`);
  const entry = treeEntries(root, commit).find((candidate) => candidate.path === path);
  if (entry === undefined || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
    throw new Error(`git blob is missing or not a regular file: ${path}`);
  }
  return execFileSync('git', ['-C', root, 'show', `${commit}:${path}`]);
}

function readProductEvidence(commit, relativePath) {
  try {
    return gitBlob(repoRoot, commit, relativePath).toString('utf8');
  } catch {
    return null;
  }
}

function verifyBlueprintIntegrity(commit) {
  const failures = [];
  const activeEntries = treeEntries(blueprintRoot, commit).filter((entry) =>
    entry.path !== '90-来源与完整性/SHA256SUMS' &&
    !entry.path.startsWith('99-暂停参考/') &&
    !/(?:^|\/)\.DS_Store$/.test(entry.path),
  );
  for (const entry of activeEntries) {
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
      failures.push(`non-regular active blueprint path: ${entry.path}`);
    }
  }
  const expectedPaths = activeEntries.map((entry) => entry.path).sort();
  const listedPaths = [];
  const seen = new Set();
  for (const line of readContainedRegularFile(blueprintRoot, '90-来源与完整性/SHA256SUMS').toString('utf8').split('\n')) {
    if (line.trim() === '') continue;
    const match = /^([0-9a-f]{64})  \.\/(.+)$/.exec(line);
    if (match === null) {
      failures.push(`invalid SHA256SUMS line: ${line}`);
      continue;
    }
    const [, expected, relativePath] = match;
    if (!isSafePath(relativePath) || seen.has(relativePath)) {
      failures.push(`unsafe or duplicate SHA256SUMS path: ${relativePath}`);
      continue;
    }
    seen.add(relativePath);
    listedPaths.push(relativePath);
    try {
      if (sha256(readContainedRegularFile(blueprintRoot, relativePath)) !== expected) failures.push(relativePath);
    } catch {
      failures.push(relativePath);
    }
  }
  if (JSON.stringify(listedPaths.sort()) !== JSON.stringify(expectedPaths)) {
    failures.push('SHA256SUMS does not cover the exact active tracked file set');
  }
  return failures;
}

const productClean = git(repoRoot, ['status', '--porcelain']) === '';
const blueprintClean = git(blueprintRoot, ['status', '--porcelain']) === '';
if (!productClean || !blueprintClean) throw new Error('F1 standing preflight requires clean product and blueprint worktrees');

const productHead = git(repoRoot, ['rev-parse', 'HEAD']);
const blueprintHead = git(blueprintRoot, ['rev-parse', 'HEAD']);
const receipt = JSON.parse(gitBlob(repoRoot, productHead, 'docs/f1-standing-receipt.json').toString('utf8'));
const manifestText = gitBlob(blueprintRoot, receipt.blueprintCommit, '90-来源与完整性/f1-standing.json').toString('utf8');
const manifest = JSON.parse(manifestText);
const executionRecordText = readProductEvidence(productHead, manifest.gateReceipt?.executionRecord);
const gateReceiptText = readProductEvidence(productHead, manifest.gateReceipt?.receiptPath);
const documentTexts = Object.fromEntries(manifest.activeDocuments.map((document) => {
  const root = document.repository === 'product' ? repoRoot : blueprintRoot;
  const commit = document.repository === 'product' ? productHead : blueprintHead;
  return [`${document.repository}:${document.path}`, gitBlob(root, commit, document.path).toString('utf8')];
}));
let receiptBlueprintIsAncestor = true;
try {
  execFileSync('git', ['-C', blueprintRoot, 'merge-base', '--is-ancestor', receipt.blueprintCommit, blueprintHead]);
} catch {
  receiptBlueprintIsAncestor = false;
}
let receiptBlueprintIsHandoff = false;
try {
  const parent = git(blueprintRoot, ['rev-parse', `${receipt.blueprintCommit}^`]);
  const firstChild = git(blueprintRoot, ['rev-list', '--first-parent', '--reverse', `${F1_GCS_HANDOFF_PARENT_COMMIT}..${blueprintHead}`]).split('\n')[0];
  receiptBlueprintIsHandoff = parent === F1_GCS_HANDOFF_PARENT_COMMIT && firstChild === receipt.blueprintCommit;
} catch {
  receiptBlueprintIsHandoff = false;
}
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
const integrityFailures = verifyBlueprintIntegrity(blueprintHead);
const productArtifactSha256s = Object.fromEntries(
  Object.keys(manifest.pinnedProductArtifactsAfterReview ?? {}).map((relativePath) => [
    relativePath,
    sha256(gitBlob(repoRoot, productHead, relativePath)),
  ]),
);

const failures = validateStandingSnapshot({
  manifest,
  receipt,
  blueprintManifestSha256: createHash('sha256').update(manifestText).digest('hex'),
  productHead,
  blueprintHead,
  receiptBlueprintIsAncestor,
  receiptBlueprintIsHandoff,
  reviewedProductCommit,
  reviewedProductIsAncestor,
  productClean,
  blueprintClean,
  productPathsAfterReview,
  productArtifactSha256s,
  blueprintIntegrityValid: integrityFailures.length === 0,
  gcsCutoverScript: JSON.parse(gitBlob(repoRoot, productHead, 'package.json').toString('utf8')).scripts?.['check:gcs-cutover'],
  documentTexts,
  designBaselinePath,
  designBaselineSha256: lstatSync(designBaselinePath).isFile() ? sha256(readFileSync(designBaselinePath)) : null,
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
  blueprintCommit: receipt.blueprintCommit,
  blueprintHead,
  blueprintManifestSha256: receipt.blueprintManifestSha256,
  gateReceipt: manifest.gateReceipt.id,
}, null, 2));
