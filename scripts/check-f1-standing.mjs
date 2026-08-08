import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const blueprintRoot = resolve(repoRoot, '../Desktop/sapilume系统蓝图');
const standing = 'F1_11_VERIFIED';
const completion = 'P1_F1_IMPLEMENTED';
const mvp = 'P1_MVP_COMPLETE';
const cutover = 'CUTOVER_NOT_STARTED';
const remediationCommit = '1a4eb0bc8e846311ad8da66a5586722a48c7a477';
const auditBase = 'e7ab2ba0ec1894ac307a4c48558799c96521ac27';

const completionDocuments = [
  resolve(repoRoot, 'README.md'),
  resolve(repoRoot, 'AGENTS.md'),
  resolve(repoRoot, 'docs/f1-execution-record.md'),
  resolve(blueprintRoot, 'README.md'),
  resolve(blueprintRoot, 'AGENTS.md'),
  resolve(blueprintRoot, '90-来源与完整性/来源清单.md'),
  resolve(blueprintRoot, '03-P1实施计划/2026-08-06-Sapilume-P1-F1实施计划-v1.md'),
  resolve(
    blueprintRoot,
    '02-P1详细设计/2026-08-08-Sapilume-P1-F1-F1-11多Agent语料与时间有效性修正设计-v1.md',
  ),
];

const failures = completionDocuments.flatMap((path) => {
  const text = readFileSync(path, 'utf8');
  return [standing, completion, mvp, cutover].filter((token) => !text.includes(token)).map(
    (token) => `${path}: missing ${token}`,
  );
});
const productRecord = readFileSync(resolve(repoRoot, 'docs/f1-execution-record.md'), 'utf8');
if (!productRecord.includes(auditBase) || !productRecord.includes(remediationCommit)) {
  failures.push('product execution record: missing audit base or remediation commit');
}
if (failures.length > 0) throw new Error(`F1 standing drift:\n${failures.join('\n')}`);
console.log(
  `F1 standing consistent: ${standing} / ${completion} / ${mvp} / ${cutover} / ${remediationCommit.slice(0, 7)}`,
);
