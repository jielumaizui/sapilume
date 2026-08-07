import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const blueprintRoot = resolve(repoRoot, '../Desktop/sapilume系统蓝图');
const standing = 'F1_00_TO_F1_10_AUDIT_REMEDIATED';
const next = 'F1_11_NEXT';
const remediationCommit = '1a4eb0bc8e846311ad8da66a5586722a48c7a477';
const auditBase = 'e7ab2ba0ec1894ac307a4c48558799c96521ac27';

const activeDocuments = [
  resolve(repoRoot, 'README.md'),
  resolve(repoRoot, 'AGENTS.md'),
  resolve(repoRoot, 'docs/f1-audit-remediation-2026-08-08.md'),
  resolve(blueprintRoot, 'README.md'),
  resolve(blueprintRoot, 'AGENTS.md'),
  resolve(blueprintRoot, '90-来源与完整性/来源清单.md'),
  resolve(blueprintRoot, '03-P1实施计划/2026-08-06-Sapilume-P1-F1实施计划-v1.md'),
];

const failures = activeDocuments.flatMap((path) => {
  const text = readFileSync(path, 'utf8');
  return [standing, next, remediationCommit].filter((token) => !text.includes(token)).map(
    (token) => `${path}: missing ${token}`,
  );
});
const productRecord = readFileSync(resolve(repoRoot, 'docs/f1-execution-record.md'), 'utf8');
if (!productRecord.includes(auditBase) || !productRecord.includes(remediationCommit)) {
  failures.push('product execution record: missing audit base or remediation commit');
}
if (failures.length > 0) throw new Error(`F1 standing drift:\n${failures.join('\n')}`);
console.log(`F1 standing consistent: ${standing} / ${next} / ${remediationCommit.slice(0, 7)}`);
