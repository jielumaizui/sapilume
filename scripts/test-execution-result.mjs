import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canReuseReceipt, currentBuildReceiptPath, repositoryInputsDigest } from './build-with-receipt.mjs';

export function executionFileDigest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function coverageSummaryDigest(summary) {
  const entries = Object.entries(summary)
    .map(([path, metrics]) => [
      path.replaceAll('\\', '/'),
      Object.entries(metrics)
        .sort(([left], [right]) => left.localeCompare(right, 'en-US'))
        .map(([name, values]) => [name, Object.entries(values).sort(([left], [right]) => left.localeCompare(right, 'en-US'))]),
    ])
    .sort(([left], [right]) => left.localeCompare(right, 'en-US'));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export function executionCandidate(root) {
  const inputDigest = repositoryInputsDigest(root);
  const build = JSON.parse(readFileSync(currentBuildReceiptPath, 'utf8'));
  if (!canReuseReceipt(build, inputDigest, root)) throw new Error('execution requires a current build with matching source and runtime outputs');
  return {
    productCommit: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim(),
    inputDigest,
    buildOutputsSha256: createHash('sha256').update(JSON.stringify(build.outputs)).digest('hex'),
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.version,
  };
}
