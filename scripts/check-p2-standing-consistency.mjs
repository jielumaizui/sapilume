import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalStandingFromManifest, validateP2Standing } from './p2-standing-consistency-lib.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const blueprintRoot = process.env.SAPILUME_BLUEPRINT_ROOT
  ? resolve(process.env.SAPILUME_BLUEPRINT_ROOT)
  : resolve(repoRoot, '../Desktop/sapilume系统蓝图');
const readProduct = (path) => readFileSync(resolve(repoRoot, path), 'utf8');
const readBlueprint = (path) => readFileSync(resolve(blueprintRoot, path), 'utf8');
const restoreSchemaClassificationBytes = readProduct('scripts/p2-restore-schema-classification.v1.json');

const connectorSource = readProduct('packages/contracts/src/agent-connector-contract.ts');
const connectorMatch = connectorSource.match(/AGENT_CONNECTOR_CONTRACT_VERSION\s*=\s*(\d+)/u);
if (!connectorMatch) throw new Error('AGENT_CONNECTOR_CONTRACT_VERSION is missing');

const snapshot = {
  manifest: JSON.parse(readBlueprint('manifest.json')),
  productHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
  migrationIds: readdirSync(resolve(repoRoot, 'db/global-migrations'))
    .map((name) => name.match(/^(\d{4})_.*\.sql$/u)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((left, right) => left - right),
  connectorVersion: Number(connectorMatch[1]),
  restoreSchemaClassification: {
    sha256: createHash('sha256').update(restoreSchemaClassificationBytes, 'utf8').digest('hex'),
    registry: JSON.parse(restoreSchemaClassificationBytes),
    design: readBlueprint('03-P2实施计划/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性实施计划-v1.md'),
  },
  connectorRuntime: {
    sharedContract: connectorSource,
    genericRoutes: readProduct('apps/core/src/adapters/loopback-http/agent-connector-routes.ts'),
    codexHook: readProduct('apps/codex-connector/src/hook-main.ts'),
    claudeCodeHook: readProduct('apps/claude-code-connector/src/hook-main.ts'),
  },
  currentDocuments: {
    productReadme: readProduct('README.md'),
    productAgents: readProduct('AGENTS.md'),
    productExecutionRecord: readProduct('docs/p2-execution-record.md'),
    blueprintReadme: readBlueprint('README.md'),
    blueprintAgents: readBlueprint('AGENTS.md'),
    currentArchitectureBaseline: readBlueprint('00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md'),
    currentArchitectureDecision: readBlueprint('00-入口与当前架构/2026-08-10-Sapilume-P1重构重启与旧GCS-01退役裁决-v1.md'),
    domainLanguage: readBlueprint('CONTEXT.md'),
    currentDesign: readBlueprint('02-P2详细设计/2026-08-17-Sapilume-P2可信认知与本地可靠性详细设计-v5.md'),
    fullV1ReliabilityDesign: readBlueprint('02-P2详细设计/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性详细设计-v1.md'),
    currentPlan: readBlueprint('03-P2实施计划/2026-08-17-Sapilume-P2可信认知与本地可靠性实施计划-v5.md'),
    p2ExecutionHandoff: readBlueprint('03-P2实施计划/2026-08-17-Sapilume-P2完整执行交接-v3.md'),
    fullV1ReliabilityPlan: readBlueprint('03-P2实施计划/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性实施计划-v1.md'),
  },
  historicalDocuments: {
    fullDesign: readBlueprint('01-完整系统设计/2026-08-04-Sapilume完整系统设计-v1.md'),
    roadmap: readBlueprint('01-完整系统设计/2026-08-04-Sapilume完整能力与阶段路线图-v1.md'),
    p2EvidenceIndex: readBlueprint('04-P2执行证据/P2-00/README.md'),
  },
};

const errors = validateP2Standing(snapshot);
const standing = canonicalStandingFromManifest(snapshot.manifest.status);
if (errors.length > 0) {
  console.error(JSON.stringify({ standing, errors }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ standing, status: 'PASS' }, null, 2));
}
