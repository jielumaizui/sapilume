import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectBlueprintRoot, parseStandingArguments } from './p2-standing-blueprint-root.mjs';
import { canonicalStandingFromManifest, isFirstParentAncestor, validateP2Standing } from './p2-standing-consistency-lib.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const options = parseStandingArguments(process.argv.slice(2));
const blueprintIdentity = inspectBlueprintRoot(options.blueprintRoot);
process.stdout.write(`${JSON.stringify(blueprintIdentity)}\n`);
if (options.runTests) {
  const result = spawnSync(
    process.execPath,
    [
      '--test',
      resolve(repoRoot, 'scripts/check-p2-standing-consistency.test.mjs'),
      resolve(repoRoot, 'scripts/p2-standing-blueprint-root.test.mjs'),
      resolve(repoRoot, 'scripts/p5-standing-consistency.test.mjs'),
      resolve(repoRoot, 'scripts/p6-standing-baseline.test.mjs'),
      resolve(repoRoot, 'scripts/p6-standing-consistency.test.mjs'),
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
      windowsHide: true,
    },
  );
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`P2_STANDING_TESTS_FAILED: ${result.error?.message ?? `exit ${result.status ?? 'unknown'}`}`);
  }
}
const blueprintRoot = blueprintIdentity.canonicalPath;
const evidenceRoot = resolve(blueprintRoot, '04-P2执行证据');
const p5EvidenceRoot = resolve(blueprintRoot, '04-P5执行证据');
const readProduct = (path) => readFileSync(resolve(repoRoot, path), 'utf8');
const readBlueprint = (path) => readFileSync(resolve(blueprintRoot, path), 'utf8');
const restoreSchemaClassificationBytes = readProduct('scripts/p2-restore-schema-classification.v1.json');
const packageDefinition = JSON.parse(readProduct('package.json'));
const blueprintManifest = JSON.parse(readBlueprint('manifest.json'));

function contained(root, candidate) {
  const path = relative(root, candidate);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function sameResolvedPath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readEvidenceFrom(root, path, maximumBytes) {
  const candidate = resolve(blueprintRoot, ...path.split('/'));
  if (!contained(root, candidate)) throw new Error('evidence path escapes the blueprint evidence root');
  const real = realpathSync.native(candidate);
  if (!contained(root, real) || !sameResolvedPath(candidate, real)) throw new Error('evidence path resolves through a link or reparse point');
  const before = lstatSync(candidate, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(maximumBytes)) throw new Error('evidence is not a bounded nofollow regular file');
  const descriptor = openSync(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameIdentity(before, opened)) throw new Error('evidence identity changed before read');
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error('evidence ended before its declared size');
      offset += count;
    }
    const afterHandle = fstatSync(descriptor, { bigint: true });
    const afterPath = lstatSync(candidate, { bigint: true });
    if (!sameIdentity(opened, afterHandle) || !sameIdentity(opened, afterPath)) throw new Error('evidence identity changed during read');
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

const readEvidence = (path, maximumBytes) => readEvidenceFrom(evidenceRoot, path, maximumBytes);
const readP5Evidence = (path, maximumBytes) => readEvidenceFrom(p5EvidenceRoot, path, maximumBytes);

function gitText(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).trim();
}

function productCommitsSinceTested(testedCommit, closureCommit) {
  const commits = gitText(repoRoot, ['rev-list', '--reverse', '--first-parent', `${testedCommit}..${closureCommit}`]);
  if (commits === '') return [];
  return commits.split(/\r?\n/u).map((commit) => {
    const parents = gitText(repoRoot, ['rev-list', '--parents', '-n', '1', commit]).split(/\s+/u).slice(1);
    const paths = gitText(repoRoot, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit]);
    return { commit, parentCount: parents.length, paths: paths === '' ? [] : paths.split(/\r?\n/u) };
  });
}

const connectorSource = readProduct('packages/contracts/src/agent-connector-contract.ts');
const connectorVersionSource = readProduct('packages/contracts/src/agent-connector-version.ts');
const connectorMatch = connectorVersionSource.match(/AGENT_CONNECTOR_CONTRACT_VERSION\s*=\s*(\d+)/u);
if (!connectorMatch) throw new Error('AGENT_CONNECTOR_CONTRACT_VERSION is missing');
const currentDocuments =
  blueprintManifest.status?.p6_execution?.local_slice_status !== undefined
    ? {
        productReadme: readProduct('README.md'),
        productAgents: readProduct('AGENTS.md'),
        productExecutionRecord: readProduct('docs/p6-execution-record.md'),
        blueprintReadme: readBlueprint('README.md'),
        blueprintAgents: readBlueprint('AGENTS.md'),
        domainLanguage: readBlueprint('CONTEXT.md'),
      }
    : blueprintManifest.status?.p5_execution !== undefined
      ? {
          productReadme: readProduct('README.md'),
          productAgents: readProduct('AGENTS.md'),
          productExecutionRecord: readProduct('docs/p5-execution-record.md'),
          blueprintReadme: readBlueprint('README.md'),
          blueprintAgents: readBlueprint('AGENTS.md'),
          domainLanguage: readBlueprint('CONTEXT.md'),
          currentDesign: readBlueprint('02-P5详细设计/2026-09-19-Sapilume-P5判断标准主动复盘与外部证据闭环详细设计-v1.md'),
          currentPlan: readBlueprint('03-P5实施计划/2026-09-20-Sapilume-P5判断标准主动复盘与外部证据闭环实施计划-v1.md'),
        }
      : blueprintManifest.status?.p4_execution !== undefined
        ? {
            productReadme: readProduct('README.md'),
            productAgents: readProduct('AGENTS.md'),
            productExecutionRecord: readProduct('docs/p4-execution-record.md'),
            blueprintReadme: readBlueprint('README.md'),
            blueprintAgents: readBlueprint('AGENTS.md'),
            domainLanguage: readBlueprint('CONTEXT.md'),
            currentDesign: readBlueprint('02-P4详细设计/2026-09-16-Sapilume-P4受控Evolution与产品成熟度详细设计-v1.md'),
            currentPlan: readBlueprint('03-P4实施计划/2026-09-16-Sapilume-P4受控Evolution与产品成熟度实施计划-v1.md'),
          }
        : blueprintManifest.status?.p3_execution === undefined
          ? {
              productReadme: readProduct('README.md'),
              productAgents: readProduct('AGENTS.md'),
              productExecutionRecord: readProduct('docs/p2-execution-record.md'),
              blueprintReadme: readBlueprint('README.md'),
              blueprintAgents: readBlueprint('AGENTS.md'),
              currentArchitectureBaseline: readBlueprint('00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md'),
              currentArchitectureDecision: readBlueprint('00-入口与当前架构/2026-08-10-Sapilume-P1重构重启与旧GCS-01退役裁决-v1.md'),
              windowsSupportDecision: readBlueprint('00-入口与当前架构/2026-08-23-Sapilume-Windows-x64唯一支持与ARM64退出裁决-v1.md'),
              domainLanguage: readBlueprint('CONTEXT.md'),
              currentDesign: readBlueprint('02-P2详细设计/2026-08-17-Sapilume-P2可信认知与本地可靠性详细设计-v5.md'),
              fullV1ReliabilityDesign: readBlueprint('02-P2详细设计/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性详细设计-v1.md'),
              currentPlan: readBlueprint('03-P2实施计划/2026-08-17-Sapilume-P2可信认知与本地可靠性实施计划-v5.md'),
              p2ExecutionHandoff: readBlueprint('03-P2实施计划/2026-08-17-Sapilume-P2完整执行交接-v3.md'),
              fullV1ReliabilityPlan: readBlueprint('03-P2实施计划/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性实施计划-v1.md'),
            }
          : {
              productReadme: readProduct('README.md'),
              productAgents: readProduct('AGENTS.md'),
              productExecutionRecord: readProduct('docs/p3-execution-record.md'),
              blueprintReadme: readBlueprint('README.md'),
              blueprintAgents: readBlueprint('AGENTS.md'),
              currentArchitectureBaseline: readBlueprint('00-入口与当前架构/2026-08-03-Sapilume逻辑架构基线-v2.2.md'),
              domainLanguage: readBlueprint('CONTEXT.md'),
              currentDesign: readBlueprint('02-P3详细设计/2026-08-30-Sapilume-P3任务认知闭环与真实Action准入详细设计-v1.md'),
              currentPlan: readBlueprint('03-P3实施计划/2026-09-14-Sapilume-P3任务认知闭环与真实Action准入实施计划-v1.md'),
            };

const snapshot = {
  manifest: blueprintManifest,
  productHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
  migrationIds: readdirSync(resolve(repoRoot, 'db/global-migrations'))
    .map((name) => name.match(/^(\d{4})_.*\.sql$/u)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((left, right) => left - right),
  connectorVersion: Number(connectorMatch[1]),
  closure: {
    expectedNodeVersion: readProduct('.node-version').trim(),
    expectedPnpmVersion: packageDefinition.packageManager.replace(/^pnpm@/u, ''),
    productExecutionRecord: readProduct('docs/p2-execution-record.md'),
    productWorktreeClean: gitText(repoRoot, ['status', '--porcelain=v1']) === '',
    blueprintWorktreeClean: gitText(blueprintRoot, ['status', '--porcelain=v1']) === '',
    readEvidence,
    isFirstParentAncestor: (ancestor, descendant, strict) => isFirstParentAncestor(repoRoot, ancestor, descendant, strict),
    productCommitsSinceTested,
  },
  productTree: (commit) => gitText(repoRoot, ['rev-parse', `${commit}^{tree}`]),
  productParents: (commit) => gitText(repoRoot, ['rev-list', '--parents', '-n', '1', commit]).split(/\s+/u).slice(1),
  productFirstParent: (commit) => {
    try {
      return gitText(repoRoot, ['rev-parse', `${commit}^1`]);
    } catch {
      return null;
    }
  },
  productFileSha256: (commit, path) =>
    createHash('sha256')
      .update(execFileSync('git', ['show', `${commit}:${path}`], { cwd: repoRoot }))
      .digest('hex'),
  productFileText: (commit, path) => execFileSync('git', ['show', `${commit}:${path}`], { cwd: repoRoot, encoding: 'utf8' }),
  productCommitsSinceTested,
  isBlueprintAncestor: (commit) => isFirstParentAncestor(blueprintRoot, commit, gitText(blueprintRoot, ['rev-parse', 'HEAD']), false),
  p5EvidenceExists: (path) => {
    try {
      readP5Evidence(path, 4 * 1024 * 1024);
      return true;
    } catch {
      return false;
    }
  },
  restoreSchemaClassification: {
    sha256: createHash('sha256').update(restoreSchemaClassificationBytes, 'utf8').digest('hex'),
    registry: JSON.parse(restoreSchemaClassificationBytes),
    design:
      blueprintManifest.status?.p6_execution?.local_slice_status !== undefined
        ? [
            readBlueprint('03-P5实施计划/2026-09-20-Sapilume-P5判断标准主动复盘与外部证据闭环实施计划-v1.md'),
            readBlueprint('03-P6实施计划/2026-09-26-Sapilume-P6持续能力学习自适应与自主运行实施计划-v1.md'),
          ]
        : blueprintManifest.status?.p5_execution !== undefined
          ? currentDocuments.currentPlan
          : blueprintManifest.status?.p4_execution !== undefined
            ? currentDocuments.currentPlan
            : blueprintManifest.status?.p3_execution === undefined
              ? readBlueprint('03-P2实施计划/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性实施计划-v1.md')
              : currentDocuments.currentPlan,
  },
  connectorRuntime: {
    sharedContract: connectorSource,
    genericRoutes: readProduct('apps/core/src/adapters/loopback-http/agent-connector-routes.ts'),
    codexHook: readProduct('apps/codex-connector/src/hook-main.ts'),
    claudeCodeHook: readProduct('apps/claude-code-connector/src/hook-main.ts'),
  },
  currentDocuments,
  historicalDocuments: {
    fullDesign: readBlueprint('01-完整系统设计/2026-08-04-Sapilume完整系统设计-v1.md'),
    roadmap: readBlueprint('01-完整系统设计/2026-08-04-Sapilume完整能力与阶段路线图-v1.md'),
    p2EvidenceIndex: readBlueprint('04-P2执行证据/P2-00/README.md'),
  },
  closureReferenceDocuments: {
    windowsSupportDecision: readBlueprint('00-入口与当前架构/2026-08-23-Sapilume-Windows-x64唯一支持与ARM64退出裁决-v1.md'),
    fullV1ReliabilityDesign: readBlueprint('02-P2详细设计/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性详细设计-v1.md'),
    fullV1ReliabilityPlan: readBlueprint('03-P2实施计划/2026-08-18-Sapilume-P2-06C至P2-06I-完整V1平台可靠性实施计划-v1.md'),
    sourceRegistry: readBlueprint('90-来源与完整性/来源清单.md'),
  },
};

const errors = validateP2Standing(snapshot);
const standing = canonicalStandingFromManifest(snapshot.manifest.status);
if (errors.length > 0) {
  console.error(JSON.stringify({ standing, errors }, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ standing, status: 'PASS', blueprintRoot: blueprintIdentity }, null, 2));
}
