import { createHash } from 'node:crypto';

export const STANDING_SCHEMA_VERSION = 'sapilume.f1-standing.v1';
export const RECEIPT_SCHEMA_VERSION = 'sapilume.f1-standing-receipt.v1';
export const STANDING_BLOCK_BEGIN = '<!-- SAPILUME_CURRENT_STANDING_BEGIN -->';
export const STANDING_BLOCK_END = '<!-- SAPILUME_CURRENT_STANDING_END -->';

const EXACT_STANDING = Object.freeze({
  slice: 'F1-11',
  designStatus: 'VERIFIED',
  implementationStatus: 'IMPLEMENTED',
  reviewStatus: 'REMEDIATED',
  mvpStatus: 'COMPLETE',
  webParityStatus: 'IMPLEMENTED_PENDING_USER_VISUAL_SIGNOFF',
  cutoverStatus: 'NOT_STARTED',
  releaseStatus: 'NOT_STARTED',
});

const MANIFEST_KEYS = [
  'schemaVersion',
  'standing',
  'reviewedProductCommit',
  'evidenceTimestamp',
  'gateReceipt',
  'activeDocuments',
  'allowedProductPathsAfterReview',
  'designBaseline',
];
const RECEIPT_KEYS = ['schemaVersion', 'blueprintCommit', 'blueprintManifestSha256'];
const STANDING_KEYS = Object.keys(EXACT_STANDING);
const DOCUMENT_KEYS = ['repository', 'path'];
const GATE_RECEIPT_KEYS = ['id', 'executionRecord', 'commands'];
const DESIGN_BASELINE_KEYS = ['path', 'sha256'];

const ACTIVE_CONTRADICTIONS = [
  /\bF1_10_VERIFIED\b/,
  /\bF1[-_ ]?11(?:\s+(?:slice|status|standing))?\s*[:=/-]\s*(?:NEXT|NOT_STARTED|PENDING)\b/i,
  /\bF1[-_ ]?11(?:\s*(?:切片|状态))?\s*[:：=/-]\s*(?:未开始|待实施|下一步)/,
  /\bP1[-_ ]?F1\b[^\n]{0,80}\b(?:NOT_IMPLEMENTED|IMPLEMENTATION_NOT_AUTHORIZED)\b/i,
  /\bP1[-_ ]?F1\b[^\n]{0,80}(?:未实现|未授权)/,
  /\b(?:WEB_LUMEN_GARDEN_PARITY_REMEDIATION_REQUIRED|WEB_PARITY_REMEDIATION_REQUIRED)\b/,
  /\bIMPLEMENTATION_NOT_AUTHORIZED\b/,
  /\bCUTOVER_(?:STARTED|COMPLETE)\b/,
  /\bP1_MVP_(?:INCOMPLETE|NOT_COMPLETE)\b/,
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys, label, failures) {
  if (!isPlainObject(value)) {
    failures.push(`${label}: expected object`);
    return false;
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}: keys ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
    return false;
  }
  return true;
}

function isFullCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function expectedDocumentStanding(manifest) {
  return {
    schemaVersion: manifest.schemaVersion,
    manifestPath: '90-来源与完整性/f1-standing.json',
    reviewedProductCommit: manifest.reviewedProductCommit,
    standing: manifest.standing,
  };
}

export function standingBlock(manifest) {
  return `${STANDING_BLOCK_BEGIN}\n${JSON.stringify(expectedDocumentStanding(manifest), null, 2)}\n${STANDING_BLOCK_END}`;
}

function parseStandingBlock(text, label, failures) {
  const starts = text.split(STANDING_BLOCK_BEGIN).length - 1;
  const ends = text.split(STANDING_BLOCK_END).length - 1;
  if (starts !== 1 || ends !== 1) {
    failures.push(`${label}: expected exactly one current-standing block, found ${starts}/${ends}`);
    return null;
  }
  const start = text.indexOf(STANDING_BLOCK_BEGIN) + STANDING_BLOCK_BEGIN.length;
  const end = text.indexOf(STANDING_BLOCK_END, start);
  try {
    return JSON.parse(text.slice(start, end).trim());
  } catch (error) {
    failures.push(`${label}: invalid current-standing JSON (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

function withoutHistoricalAndStanding(text) {
  const withoutHistorical = text.replace(
    /<!-- SAPILUME_HISTORICAL_BEGIN -->[\s\S]*?<!-- SAPILUME_HISTORICAL_END -->/g,
    '',
  );
  return withoutHistorical.replace(
    /<!-- SAPILUME_CURRENT_STANDING_BEGIN -->[\s\S]*?<!-- SAPILUME_CURRENT_STANDING_END -->/g,
    '',
  );
}

export function validateStandingSnapshot(snapshot) {
  const failures = [];
  const { manifest, receipt } = snapshot;
  const manifestShape = exactKeys(manifest, MANIFEST_KEYS, 'manifest', failures);
  const receiptShape = exactKeys(receipt, RECEIPT_KEYS, 'receipt', failures);
  if (!manifestShape || !receiptShape) return failures;

  if (manifest.schemaVersion !== STANDING_SCHEMA_VERSION) {
    failures.push(`manifest: unsupported schemaVersion ${String(manifest.schemaVersion)}`);
  }
  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    failures.push(`receipt: unsupported schemaVersion ${String(receipt.schemaVersion)}`);
  }
  if (exactKeys(manifest.standing, STANDING_KEYS, 'manifest.standing', failures)) {
    for (const [key, expected] of Object.entries(EXACT_STANDING)) {
      if (manifest.standing[key] !== expected) {
        failures.push(`manifest.standing.${key}: ${String(manifest.standing[key])} != ${expected}`);
      }
    }
  }
  if (!isFullCommit(manifest.reviewedProductCommit)) {
    failures.push('manifest.reviewedProductCommit: full 40-character commit required');
  }
  if (!isFullCommit(receipt.blueprintCommit)) {
    failures.push('receipt.blueprintCommit: full 40-character commit required');
  }
  if (typeof receipt.blueprintManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.blueprintManifestSha256)) {
    failures.push('receipt.blueprintManifestSha256: sha256 required');
  } else if (receipt.blueprintManifestSha256 !== snapshot.blueprintManifestSha256) {
    failures.push('receipt.blueprintManifestSha256: does not match the active manifest bytes');
  }
  if (receipt.blueprintCommit !== snapshot.blueprintHead) {
    failures.push(`blueprint HEAD ${snapshot.blueprintHead} != receipt ${receipt.blueprintCommit}`);
  }
  if (manifest.reviewedProductCommit !== snapshot.reviewedProductCommit) {
    failures.push(`reviewed product commit ${snapshot.reviewedProductCommit} != manifest ${manifest.reviewedProductCommit}`);
  }
  if (!snapshot.reviewedProductIsAncestor) {
    failures.push('manifest.reviewedProductCommit is not an ancestor of product HEAD');
  }
  if (!snapshot.productClean) failures.push('product worktree is dirty');
  if (!snapshot.blueprintClean) failures.push('blueprint worktree is dirty');
  if (!snapshot.blueprintIntegrityValid) failures.push('blueprint SHA256SUMS integrity check failed');

  if (!Array.isArray(manifest.allowedProductPathsAfterReview)) {
    failures.push('manifest.allowedProductPathsAfterReview: expected array');
  } else {
    const allowed = new Set(manifest.allowedProductPathsAfterReview);
    for (const path of snapshot.productPathsAfterReview) {
      if (!allowed.has(path)) failures.push(`product changed after review outside evidence boundary: ${path}`);
    }
  }

  if (exactKeys(manifest.gateReceipt, GATE_RECEIPT_KEYS, 'manifest.gateReceipt', failures)) {
    if (typeof manifest.gateReceipt.id !== 'string' || manifest.gateReceipt.id.length === 0) {
      failures.push('manifest.gateReceipt.id: non-empty string required');
    }
    if (typeof manifest.gateReceipt.executionRecord !== 'string' || manifest.gateReceipt.executionRecord.length === 0) {
      failures.push('manifest.gateReceipt.executionRecord: non-empty path required');
    }
    if (!Array.isArray(manifest.gateReceipt.commands) || manifest.gateReceipt.commands.length === 0) {
      failures.push('manifest.gateReceipt.commands: non-empty array required');
    }
  }
  if (!Array.isArray(manifest.activeDocuments) || manifest.activeDocuments.length === 0) {
    failures.push('manifest.activeDocuments: non-empty array required');
  } else {
    const seen = new Set();
    for (const [index, document] of manifest.activeDocuments.entries()) {
      if (!exactKeys(document, DOCUMENT_KEYS, `manifest.activeDocuments[${index}]`, failures)) continue;
      const key = `${document.repository}:${document.path}`;
      if (seen.has(key)) failures.push(`manifest.activeDocuments: duplicate ${key}`);
      seen.add(key);
      const text = snapshot.documentTexts[key];
      if (typeof text !== 'string') {
        failures.push(`${key}: active document missing`);
        continue;
      }
      const block = parseStandingBlock(text, key, failures);
      if (block !== null && JSON.stringify(block) !== JSON.stringify(expectedDocumentStanding(manifest))) {
        failures.push(`${key}: current-standing block differs from manifest`);
      }
      const activeText = withoutHistoricalAndStanding(text);
      for (const contradiction of ACTIVE_CONTRADICTIONS) {
        if (contradiction.test(activeText)) {
          failures.push(`${key}: active contradiction matched ${contradiction}`);
        }
      }
    }
    for (const key of Object.keys(snapshot.documentTexts)) {
      if (!seen.has(key)) failures.push(`${key}: document supplied but not declared active`);
    }
  }

  if (exactKeys(manifest.designBaseline, DESIGN_BASELINE_KEYS, 'manifest.designBaseline', failures)) {
    if (manifest.designBaseline.path !== snapshot.designBaselinePath) {
      failures.push('manifest.designBaseline.path: does not match checked baseline path');
    }
    if (manifest.designBaseline.sha256 !== snapshot.designBaselineSha256) {
      failures.push('manifest.designBaseline.sha256: original HTML digest changed');
    }
  }
  if (Number.isNaN(Date.parse(manifest.evidenceTimestamp))) {
    failures.push('manifest.evidenceTimestamp: ISO timestamp required');
  }
  return failures;
}
