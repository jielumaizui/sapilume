import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { F1_GCS_HANDOFF_PARENT_COMMIT, PINNED_PRODUCT_ARTIFACT_PATHS } from './f1-standing-lib.mjs';

export const BASELINE_PRODUCT_COMMIT = 'd61379c749fa0a890ec98f294866289fa6c2500d';
export const BASELINE_BLUEPRINT_COMMIT = F1_GCS_HANDOFF_PARENT_COMMIT;
export const BASELINE_SCHEMA_VERSION = 39;
export const BASELINE_CONTRACT_VERSION = 11;
export const GCS_DIFF_CHECK_COMMAND = `git diff --check ${BASELINE_PRODUCT_COMMIT}..HEAD`;
export const REQUIRED_GCS_GATE_COMMANDS = Object.freeze([
  'pnpm check:gcs-cutover',
  'pnpm check:f1-standing',
  'pnpm build',
  'pnpm typecheck',
  'pnpm test',
  'pnpm test:e2e',
  'pnpm test:performance',
  GCS_DIFF_CHECK_COMMAND,
]);

const EXECUTED_GCS_GATE_COMMANDS = Object.freeze(REQUIRED_GCS_GATE_COMMANDS.slice(1));

const EXPECTED_PACKAGE_GATE_SCRIPTS = Object.freeze({
  'check:gcs-cutover': 'node --test scripts/check-global-cognition-cutover.test.mjs && node scripts/check-global-cognition-cutover.mjs',
  'check:f1-standing': 'node --test scripts/check-f1-standing.test.mjs && node scripts/check-f1-standing.mjs',
  build: 'pnpm -r build',
  typecheck: 'pnpm -r typecheck && tsc -p tsconfig.e2e.json',
  test: 'pnpm -r build && pnpm -r --if-present test',
  'test:e2e': 'pnpm build && playwright test',
  'test:performance': 'pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts && pnpm build && pnpm exec playwright test --config=playwright.performance.config.ts',
});

const GCS_00_ALLOWED_PRODUCT_PATHS = new Set([
  'docs/f1-standing-receipt.json',
  'docs/global-cognition-space-execution-record.md',
  'package.json',
  'scripts/check-f1-standing.mjs',
  'scripts/check-f1-standing.test.mjs',
  'scripts/check-global-cognition-cutover.mjs',
  'scripts/check-global-cognition-cutover.test.mjs',
  'scripts/f1-standing-lib.mjs',
]);

const GCS_00_ALLOWED_BLUEPRINT_PATHS = new Set([
  '00-入口与当前架构/2026-08-09-Sapilume全局认知空间与Project退出架构增补-v1.md',
  '01-完整系统设计/2026-08-09-Sapilume全局认知空间与三认知空间重构设计-v1.md',
  '03-P1实施计划/2026-08-09-Sapilume全局认知空间与Project退出实施计划-v1.md',
  '90-来源与完整性/SHA256SUMS',
  '90-来源与完整性/f1-standing.json',
  '90-来源与完整性/来源清单.md',
  'AGENTS.md',
  'CONTEXT.md',
  'README.md',
  'manifest.json',
]);

const EXPECTED_BASELINE_BLUEPRINT_INTEGRITY = Object.freeze({
  manifestSha256: '187f9dcff7159dd6ca964ff95d228f15d1970bd18051bc847353d147916701c9',
  checksumFileSha256: '72266ce9ef8b4e52923a725aed8f2305a31c62d23e47f0ae838967d7974ad7c7',
  trackedPathCount: 72,
  trackedPathsSha256: '064cd3c92c4e5a2add16528d1933f6e584cc07bab7065f3c5f426520bfe29c61',
});

const PROJECT_TOKEN = /\b(?:Project[A-Za-z0-9_]*|projects?|project(?:_[A-Za-z0-9_]+|[A-Z][A-Za-z0-9_]*)?|PROJECT(?:_[A-Z0-9_]+)*)\b/g;
const TEXT_EXTENSIONS = new Set(['.css', '.js', '.json', '.jsx', '.md', '.mjs', '.sql', '.ts', '.tsx']);
const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const blueprintRoot = resolve(repoRoot, '../Desktop/sapilume系统蓝图');

// Filled from the clean GCS-00 base. This is deliberately literal: deriving it
// from the current tree would let a partial Project removal make baseline mode
// green and erase the very cutover inventory this gate exists to preserve.
const EXPECTED_PRODUCTION_BASELINE = Object.freeze({
  fileCount: 92,
  occurrenceCount: 1_709,
  digest: '606ae4d0bf068ac1d1d832cbcbb6a2ad61e3eb7414de4bd3e57bbcf55a71d847',
  owners: Object.freeze({
    AgentRuntime: { files: 2, occurrences: 17 },
    Cognition: { files: 12, occurrences: 143 },
    CompositionPlatform: { files: 6, occurrences: 13 },
    ConnectorBridge: { files: 3, occurrences: 11 },
    ConnectorGateway: { files: 6, occurrences: 83 },
    Context: { files: 2, occurrences: 21 },
    ControlCenter: { files: 22, occurrences: 369 },
    DataLifecycle: { files: 2, occurrences: 43 },
    LoopbackHttp: { files: 5, occurrences: 194 },
    OtherProduction: { files: 4, occurrences: 29 },
    SharedContracts: { files: 1, occurrences: 23 },
    SourceEvidence: { files: 4, occurrences: 134 },
    SqliteAdapters: { files: 11, occurrences: 264 },
    SupportProjection: { files: 9, occurrences: 242 },
    UserControl: { files: 3, occurrences: 123 },
  }),
});

const EXPECTED_DEPENDENCY_GRAPH = Object.freeze({
  files: 197,
  edges: 786,
  workspaceEdges: 79,
  stronglyConnectedComponents: Object.freeze([
    Object.freeze([
      'apps/control-center/src/app/route-registry.ts',
      'apps/control-center/src/features/garden/GardenExperience.tsx',
      'apps/control-center/src/pages/GardenPage.tsx',
    ]),
    Object.freeze([
      'apps/control-center/src/features/garden/GardenCanvas.tsx',
      'apps/control-center/src/features/garden/GardenIllustration.tsx',
      'apps/control-center/src/features/garden/garden-canvas-renderer.ts',
    ]),
  ]),
});

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', ...options }).trim();
}

function gitLines(root, args) {
  const output = git(root, args);
  return output === '' ? [] : output.split('\n').filter(Boolean);
}

function isAncestor(root, ancestor, descendant = 'HEAD') {
  try {
    execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

export function parseStatusPaths(output) {
  const normalized = output.trimEnd();
  return normalized === '' ? [] : normalized.split('\n').map((line) => line.slice(3).split(' -> ').at(-1));
}

function statusPaths(root) {
  return parseStatusPaths(execFileSync(
    'git',
    ['-C', root, '-c', 'core.quotepath=false', 'status', '--porcelain'],
    { encoding: 'utf8' },
  ));
}

function readContainedRegularFile(root, path, encoding = null) {
  const rootPath = realpathSync(root);
  const candidate = resolve(rootPath, path);
  const stat = lstatSync(candidate);
  if (!stat.isFile()) throw new Error(`tracked path is not a regular file: ${path}`);
  const target = realpathSync(candidate);
  if (!target.startsWith(`${rootPath}/`)) throw new Error(`tracked path escapes repository: ${path}`);
  return encoding === null ? readFileSync(target) : readFileSync(target, encoding);
}

export function isTestPath(path) {
  return path.startsWith('tests/') ||
    path.includes('/test-fixtures/') ||
    path.includes('/test-support/') ||
    path.includes('/performance/') ||
    /\.(?:integration|test|spec)\.[^.]+$/.test(path);
}

function isProductionPath(path) {
  return /^(?:apps|packages)\/[^/]+\/src\//.test(path) && !isTestPath(path);
}

function productionOwner(path) {
  if (path.startsWith('packages/contracts/')) return 'SharedContracts';
  if (path.startsWith('apps/codex-connector/')) return 'ConnectorBridge';
  if (path.startsWith('apps/control-center/')) return 'ControlCenter';
  if (path.includes('/modules/user-control/')) return 'UserControl';
  if (path.includes('/modules/connector-turn/') || path.includes('/gateway/local-agent-gateway/')) return 'ConnectorGateway';
  if (path.includes('/modules/source-evidence/') || path.includes('/application/source-ingestion')) return 'SourceEvidence';
  if (path.includes('/modules/data-lifecycle/')) return 'DataLifecycle';
  if (path.includes('/modules/cognition/')) return 'Cognition';
  if (path.includes('/modules/context/')) return 'Context';
  if (path.includes('/modules/agent-runtime/')) return 'AgentRuntime';
  if (path.includes('/support/')) return 'SupportProjection';
  if (path.includes('/adapters/loopback-http/')) return 'LoopbackHttp';
  if (path.includes('/adapters/sqlite/')) return 'SqliteAdapters';
  if (path.includes('/composition/') || path.endsWith('/main.ts')) return 'CompositionPlatform';
  return 'OtherProduction';
}

function scanFile(path, text, owner) {
  const lines = [];
  let occurrences = 0;
  for (const [index, line] of text.split('\n').entries()) {
    const matches = [...line.matchAll(PROJECT_TOKEN)];
    if (matches.length === 0) continue;
    lines.push(index + 1);
    occurrences += matches.length;
  }
  return occurrences === 0 ? null : { path, owner, occurrences, lines };
}

function scanTrackedFiles(root, paths, ownerForPath) {
  return paths.flatMap((path) => {
    if (!TEXT_EXTENSIONS.has(extname(path))) return [];
    const match = scanFile(path, readContainedRegularFile(root, path, 'utf8'), ownerForPath(path));
    return match === null ? [] : [match];
  }).sort((left, right) => left.path.localeCompare(right.path));
}

function productionBaseline(files) {
  const owners = {};
  for (const file of files) {
    const current = owners[file.owner] ?? { files: 0, occurrences: 0 };
    owners[file.owner] = {
      files: current.files + 1,
      occurrences: current.occurrences + file.occurrences,
    };
  }
  const canonical = files.map(({ path, owner, occurrences, lines }) => ({ path, owner, occurrences, lines }));
  return {
    fileCount: files.length,
    occurrenceCount: files.reduce((sum, file) => sum + file.occurrences, 0),
    digest: createHash('sha256').update(JSON.stringify(canonical)).digest('hex'),
    owners: Object.fromEntries(Object.entries(owners).sort(([left], [right]) => left.localeCompare(right))),
  };
}

function migrationInventory(productFiles) {
  return productFiles.flatMap((path) => {
    const match = /^db\/migrations\/(\d{4})_.+\.sql$/.exec(path);
    return match === null ? [] : [Number.parseInt(match[1], 10)];
  }).sort((left, right) => left - right);
}

function connectorContractVersion() {
  const source = readContainedRegularFile(repoRoot, 'packages/contracts/src/agent-connector-contract.ts', 'utf8');
  const match = /export const AGENT_CONNECTOR_CONTRACT_VERSION = (\d+);/.exec(source);
  return match === null ? null : Number.parseInt(match[1], 10);
}

function moduleSpecifiers(source) {
  const specifiers = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) specifiers.add(match[1]);
    }
  }
  return [...specifiers];
}

export function workspaceExportTargets() {
  const targets = new Map();
  const packagePaths = gitLines(repoRoot, ['ls-files', 'apps/*/package.json', 'packages/*/package.json']);
  for (const packagePath of packagePaths) {
    const packageDirectory = dirname(resolve(repoRoot, packagePath));
    const definition = JSON.parse(readContainedRegularFile(repoRoot, packagePath, 'utf8'));
    if (typeof definition.name !== 'string' || definition.exports === null || typeof definition.exports !== 'object') continue;
    for (const [subpath, entry] of Object.entries(definition.exports)) {
      const source = typeof entry === 'object' && entry !== null ? entry.types : null;
      if (typeof source !== 'string') continue;
      const specifier = subpath === '.' ? definition.name : `${definition.name}/${subpath.replace(/^\.\//, '')}`;
      targets.set(specifier, resolve(packageDirectory, source));
    }
  }
  return targets;
}

function resolveImport(importer, specifier, known, workspaceTargets) {
  if (!specifier.startsWith('.')) {
    const target = workspaceTargets.get(specifier);
    return target !== undefined && known.has(target) ? target : null;
  }
  const raw = resolve(dirname(importer), specifier);
  const candidates = extname(raw) === '.js'
    ? [raw.slice(0, -3) + '.ts', raw.slice(0, -3) + '.tsx']
    : [raw, `${raw}.ts`, `${raw}.tsx`, resolve(raw, 'index.ts'), resolve(raw, 'index.tsx')];
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

function stronglyConnectedComponents(graph) {
  let nextIndex = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  const visit = (node) => {
    const index = nextIndex++;
    indices.set(node, index);
    lowLinks.set(node, index);
    stack.push(node);
    onStack.add(node);
    for (const dependency of graph.get(node) ?? []) {
      if (!indices.has(dependency)) {
        visit(dependency);
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(dependency)));
      } else if (onStack.has(dependency)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(dependency)));
      }
    }
    if (lowLinks.get(node) !== indices.get(node)) return;
    const component = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    components.push(component);
  };
  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
  return components;
}

export function cyclicComponents(graph) {
  return stronglyConnectedComponents(graph).filter((component) =>
    component.length > 1 || (component.length === 1 && graph.get(component[0])?.includes(component[0])),
  );
}

export function dependencyGraph(productionPaths) {
  const typescriptPaths = productionPaths.filter((path) => /\.tsx?$/.test(path));
  const absolutePaths = typescriptPaths.map((path) => resolve(repoRoot, path));
  const known = new Set(absolutePaths);
  const workspaceTargets = workspaceExportTargets();
  const graph = new Map();
  let workspaceEdges = 0;
  for (const file of absolutePaths) {
    const dependencies = moduleSpecifiers(readContainedRegularFile(repoRoot, relative(repoRoot, file), 'utf8')).flatMap((specifier) => {
      const target = resolveImport(file, specifier, known, workspaceTargets);
      if (target === null) return [];
      return [{ target, workspace: !specifier.startsWith('.') }];
    });
    const unique = new Map(dependencies.map((dependency) => [dependency.target, dependency.workspace]));
    workspaceEdges += [...unique.values()].filter(Boolean).length;
    graph.set(file, [...unique.keys()]);
  }
  const cycles = cyclicComponents(graph)
    .map((component) => component.map((path) => relative(repoRoot, path)).sort())
    .sort((left, right) => left.join('/').localeCompare(right.join('/')));
  return {
    files: graph.size,
    edges: [...graph.values()].reduce((sum, edges) => sum + edges.length, 0),
    workspaceEdges,
    stronglyConnectedComponents: cycles,
  };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function pinnedProductArtifactsIntegrity() {
  const failures = [];
  try {
    const receipt = JSON.parse(readContainedRegularFile(repoRoot, 'docs/f1-standing-receipt.json', 'utf8'));
    if (!isAncestor(blueprintRoot, receipt.blueprintCommit)) failures.push('F1 receipt blueprint commit is not an ancestor');
    const blueprintHead = git(blueprintRoot, ['rev-parse', 'HEAD']);
    const parent = git(blueprintRoot, ['rev-parse', `${receipt.blueprintCommit}^`]);
    const firstChild = git(blueprintRoot, ['rev-list', '--first-parent', '--reverse', `${BASELINE_BLUEPRINT_COMMIT}..${blueprintHead}`]).split('\n')[0];
    if (parent !== BASELINE_BLUEPRINT_COMMIT || firstChild !== receipt.blueprintCommit) {
      failures.push('F1 receipt does not select the unique first-parent handoff commit');
    }
    const manifestBytes = execFileSync(
      'git',
      ['-C', blueprintRoot, 'show', `${receipt.blueprintCommit}:90-来源与完整性/f1-standing.json`],
    );
    if (sha256(manifestBytes) !== receipt.blueprintManifestSha256) failures.push('F1 receipt manifest digest mismatch');
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    const pinned = manifest.pinnedProductArtifactsAfterReview;
    if (pinned === null || typeof pinned !== 'object' || Array.isArray(pinned)) {
      failures.push('F1 receipt manifest has no pinned product artifact map');
    } else {
      if (JSON.stringify(Object.keys(pinned).sort()) !== JSON.stringify([...PINNED_PRODUCT_ARTIFACT_PATHS].sort())) {
        failures.push('F1 receipt manifest does not pin the exact six-artifact trust set');
      }
      const productHead = git(repoRoot, ['rev-parse', 'HEAD']);
      for (const [path, expected] of Object.entries(pinned)) {
        if (path.startsWith('/') || path.split('/').includes('..') || !/^[0-9a-f]{64}$/.test(expected)) {
          failures.push(`invalid pinned product artifact: ${path}`);
          continue;
        }
        try {
          const actual = sha256(execFileSync('git', ['-C', repoRoot, 'show', `${productHead}:${path}`]));
          if (actual !== expected) failures.push(`pinned product artifact changed: ${path}`);
        } catch {
          failures.push(`pinned product artifact missing: ${path}`);
        }
      }
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  return { valid: failures.length === 0, failures };
}

function isBlueprintIntegrityPath(path) {
  return path !== '90-来源与完整性/SHA256SUMS' &&
    !path.startsWith('99-暂停参考/') &&
    !/(?:^|\/)\.DS_Store$/.test(path);
}

function canonicalPathDigest(paths) {
  return sha256(`${paths.join('\n')}\n`);
}

function baselineBlueprintIntegrity() {
  const manifest = git(blueprintRoot, ['show', `${BASELINE_BLUEPRINT_COMMIT}:manifest.json`], { maxBuffer: 4 * 1024 * 1024 });
  const checksumFile = git(blueprintRoot, ['show', `${BASELINE_BLUEPRINT_COMMIT}:90-来源与完整性/SHA256SUMS`], { maxBuffer: 4 * 1024 * 1024 });
  const trackedPaths = gitLines(blueprintRoot, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', BASELINE_BLUEPRINT_COMMIT]).filter(isBlueprintIntegrityPath);
  const actual = {
    manifestSha256: sha256(`${manifest}\n`),
    checksumFileSha256: sha256(`${checksumFile}\n`),
    trackedPathCount: trackedPaths.length,
    trackedPathsSha256: canonicalPathDigest(trackedPaths),
  };
  return { actual, expected: EXPECTED_BASELINE_BLUEPRINT_INTEGRITY, valid: same(actual, EXPECTED_BASELINE_BLUEPRINT_INTEGRITY) };
}

export function parseChecksumManifest(checksumText, trackedPaths) {
  const failures = [];
  const entries = new Map();
  for (const line of checksumText.split('\n')) {
    if (line === '') continue;
    const match = /^([0-9a-f]{64})  \.\/(.+)$/.exec(line);
    if (match === null) {
      failures.push(`invalid checksum line: ${line}`);
      continue;
    }
    const [, expected, path] = match;
    if (path.startsWith('/') || path.split('/').includes('..') || entries.has(path)) {
      failures.push(`unsafe or duplicate checksum path: ${path}`);
      continue;
    }
    entries.set(path, expected);
  }
  if (!same([...entries.keys()].sort(), trackedPaths)) {
    failures.push('SHA256SUMS does not cover the exact active tracked file set');
  }
  return { entries, failures };
}

function blueprintIntegrity() {
  const root = realpathSync(blueprintRoot);
  const trackedPaths = gitLines(blueprintRoot, ['-c', 'core.quotepath=false', 'ls-files']).filter(isBlueprintIntegrityPath);
  const checksumText = readContainedRegularFile(root, '90-来源与完整性/SHA256SUMS', 'utf8');
  const { entries, failures } = parseChecksumManifest(checksumText, trackedPaths);
  for (const [path, expected] of entries) {
    try {
      const target = realpathSync(resolve(root, path));
      if (!target.startsWith(`${root}/`) || !lstatSync(target).isFile()) {
        failures.push(`checksum path escapes blueprint or is not a file: ${path}`);
        continue;
      }
      if (sha256(readContainedRegularFile(root, path)) !== expected) failures.push(`checksum mismatch: ${path}`);
    } catch {
      failures.push(`checksum path is unreadable: ${path}`);
    }
  }
  try {
    JSON.parse(readContainedRegularFile(root, 'manifest.json', 'utf8'));
  } catch {
    failures.push('manifest.json is not valid JSON');
  }
  return {
    valid: failures.length === 0,
    failures,
    trackedPathCount: trackedPaths.length,
    trackedPathsSha256: canonicalPathDigest(trackedPaths),
    checksumFileSha256: sha256(checksumText),
    manifestSha256: sha256(readContainedRegularFile(root, 'manifest.json')),
  };
}

export function matchingGateCommands(scripts) {
  return REQUIRED_GCS_GATE_COMMANDS.filter((command) => {
    if (command === GCS_DIFF_CHECK_COMMAND) return true;
    const match = /^pnpm (.+)$/.exec(command);
    return match !== null && scripts[match[1]] === EXPECTED_PACKAGE_GATE_SCRIPTS[match[1]];
  });
}

function availableGateCommands() {
  const scripts = JSON.parse(readContainedRegularFile(repoRoot, 'package.json', 'utf8')).scripts ?? {};
  return matchingGateCommands(scripts);
}

function executeGateCommand(command) {
  const [executable, ...args] = command.split(' ');
  execFileSync(executable, args, { cwd: repoRoot, stdio: 'inherit' });
}

export function runRequiredGates(run = executeGateCommand) {
  return EXECUTED_GCS_GATE_COMMANDS.map((command) => {
    try {
      run(command);
      return { command, outcome: 'PASS' };
    } catch (error) {
      return {
        command,
        outcome: 'FAIL',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export function collectGlobalCognitionInventory(mode = 'baseline') {
  const productFiles = gitLines(repoRoot, ['-c', 'core.quotepath=false', 'ls-files']);
  const blueprintFiles = gitLines(blueprintRoot, ['-c', 'core.quotepath=false', 'ls-files']).filter((path) => !path.startsWith('99-暂停参考/'));
  const productionPaths = productFiles.filter(isProductionPath);
  const testPaths = productFiles.filter(isTestPath);
  const migrationPaths = productFiles.filter((path) => path.startsWith('db/migrations/'));
  const productionReferences = scanTrackedFiles(repoRoot, productionPaths, productionOwner);
  const versions = migrationInventory(productFiles);
  return {
    mode,
    product: {
      baselineCommit: BASELINE_PRODUCT_COMMIT,
      head: git(repoRoot, ['rev-parse', 'HEAD']),
      baselineIsAncestor: isAncestor(repoRoot, BASELINE_PRODUCT_COMMIT),
      changedPaths: gitLines(repoRoot, ['diff', '--name-only', `${BASELINE_PRODUCT_COMMIT}..HEAD`]),
      worktreePaths: statusPaths(repoRoot),
      pinnedArtifacts: pinnedProductArtifactsIntegrity(),
    },
    blueprint: {
      baselineCommit: BASELINE_BLUEPRINT_COMMIT,
      head: git(blueprintRoot, ['rev-parse', 'HEAD']),
      baselineIsAncestor: isAncestor(blueprintRoot, BASELINE_BLUEPRINT_COMMIT),
      changedPaths: gitLines(blueprintRoot, ['-c', 'core.quotepath=false', 'diff', '--name-only', `${BASELINE_BLUEPRINT_COMMIT}..HEAD`]),
      worktreePaths: statusPaths(blueprintRoot),
      baselineIntegrity: baselineBlueprintIntegrity(),
      integrity: blueprintIntegrity(),
    },
    schema: { latestVersion: versions.at(-1) ?? 0, versions },
    contractVersion: connectorContractVersion(),
    projectReferences: {
      production: productionReferences,
      tests: scanTrackedFiles(repoRoot, testPaths, () => 'Tests'),
      historyMigrations: scanTrackedFiles(repoRoot, migrationPaths, () => 'HistoryMigrations'),
      blueprint: scanTrackedFiles(blueprintRoot, blueprintFiles, () => 'Blueprint'),
    },
    productionBaseline: productionBaseline(productionReferences),
    expectedProductionBaseline: EXPECTED_PRODUCTION_BASELINE,
    dependencyGraph: dependencyGraph(productionPaths),
    expectedDependencyGraph: EXPECTED_DEPENDENCY_GRAPH,
    gateCommands: availableGateCommands(),
    gateResults: [],
  };
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function validateGlobalCognitionInventory(snapshot, { requireGateResults = true } = {}) {
  const failures = [];
  if (!['baseline', 'cutover'].includes(snapshot.mode)) failures.push(`unsupported mode: ${String(snapshot.mode)}`);
  if (snapshot.product.baselineCommit !== BASELINE_PRODUCT_COMMIT || !snapshot.product.baselineIsAncestor) {
    failures.push('frozen product baseline is not an ancestor of current HEAD');
  }
  if (snapshot.blueprint.baselineCommit !== BASELINE_BLUEPRINT_COMMIT || !snapshot.blueprint.baselineIsAncestor) {
    failures.push('frozen blueprint baseline is not an ancestor of current HEAD');
  }
  if (snapshot.product.worktreePaths.length > 0) failures.push(`product worktree is dirty: ${snapshot.product.worktreePaths.join(', ')}`);
  if (!snapshot.product.pinnedArtifacts.valid) {
    failures.push(`pinned product artifacts are invalid: ${snapshot.product.pinnedArtifacts.failures.join('; ')}`);
  }
  if (snapshot.blueprint.worktreePaths.length > 0) failures.push(`blueprint worktree is dirty: ${snapshot.blueprint.worktreePaths.join(', ')}`);
  if (!snapshot.blueprint.baselineIntegrity.valid) failures.push('frozen blueprint baseline integrity is invalid');
  if (!snapshot.blueprint.integrity.valid) {
    failures.push(`blueprint integrity is invalid: ${snapshot.blueprint.integrity.failures.join('; ')}`);
  }
  const expectedSequence = Array.from({ length: snapshot.schema.latestVersion }, (_, index) => index + 1);
  if (!same(snapshot.schema.versions, expectedSequence)) failures.push('migration sequence is not contiguous from 1');
  if (!same(snapshot.gateCommands, REQUIRED_GCS_GATE_COMMANDS)) failures.push('exact GCS gate command set is required');
  if (requireGateResults) {
    const commands = snapshot.gateResults.map((result) => result.command);
    if (!same(commands, EXECUTED_GCS_GATE_COMMANDS) || snapshot.gateResults.some((result) => result.outcome !== 'PASS')) {
      failures.push('every required GCS child gate must be executed and pass');
    }
  }

  if (snapshot.mode === 'baseline') {
    if (snapshot.schema.latestVersion !== BASELINE_SCHEMA_VERSION) failures.push(`baseline requires schema ${BASELINE_SCHEMA_VERSION}`);
    if (snapshot.contractVersion !== BASELINE_CONTRACT_VERSION) failures.push(`baseline requires connector contract ${BASELINE_CONTRACT_VERSION}`);
    if (!same(snapshot.productionBaseline, snapshot.expectedProductionBaseline)) failures.push('production Project inventory drift from frozen baseline');
    if (!same(snapshot.dependencyGraph, snapshot.expectedDependencyGraph)) failures.push('production dependency graph drift from frozen baseline');
    const unexpected = snapshot.product.changedPaths.filter((path) => !GCS_00_ALLOWED_PRODUCT_PATHS.has(path));
    if (unexpected.length > 0) failures.push(`product paths changed outside GCS-00 boundary: ${unexpected.join(', ')}`);
    const unexpectedBlueprint = snapshot.blueprint.changedPaths.filter((path) => !GCS_00_ALLOWED_BLUEPRINT_PATHS.has(path));
    if (unexpectedBlueprint.length > 0) failures.push(`blueprint paths changed outside GCS-00 boundary: ${unexpectedBlueprint.join(', ')}`);
  }

  if (snapshot.mode === 'cutover') {
    if (snapshot.schema.latestVersion < 40) failures.push('cutover requires schema 40 or newer');
    if (snapshot.contractVersion !== 12) failures.push('cutover requires connector contract 12');
    if (snapshot.dependencyGraph.stronglyConnectedComponents.length > 0) failures.push('cutover dependency graph still contains SCCs');
    if (snapshot.projectReferences.production.length > 0 || snapshot.productionBaseline.occurrenceCount > 0) {
      failures.push('cutover still has a production Project owner/reference');
    }
  }
  return failures;
}

function main() {
  const modeIndex = process.argv.indexOf('--mode');
  const mode = modeIndex === -1 ? 'baseline' : process.argv[modeIndex + 1];
  const inventory = collectGlobalCognitionInventory(mode);
  const preflightFailures = validateGlobalCognitionInventory(inventory, { requireGateResults: false });
  if (preflightFailures.length > 0) {
    console.log(JSON.stringify({ outcome: 'FAIL', ...inventory, failures: preflightFailures }, null, 2));
    process.exitCode = 1;
    return;
  }
  const gateResults = runRequiredGates();
  const finalInventory = collectGlobalCognitionInventory(mode);
  finalInventory.gateResults = gateResults;
  const failures = validateGlobalCognitionInventory(finalInventory);
  console.log(JSON.stringify({ outcome: failures.length === 0 ? 'PASS' : 'FAIL', ...finalInventory, failures }, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
