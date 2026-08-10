import { createHash } from 'node:crypto';
import { extname, posix } from 'node:path';
import ts from 'typescript';

const PROJECT_TOKEN = /\b(?:Project[A-Za-z0-9_]*|projects?|project(?:_[A-Za-z0-9_]+|[A-Z][A-Za-z0-9_]*)?|PROJECT(?:_[A-Z0-9_]+)*)\b/g;
const SOURCE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx']);
const TEXT_EXTENSIONS = new Set([...SOURCE_EXTENSIONS, '.css', '.json']);

export const BASELINE_PROJECT_CEILINGS = Object.freeze({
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
});

export const BASELINE_SCCS = Object.freeze([
  Object.freeze([
    'apps/control-center/src/app/route-registry.ts',
    'apps/control-center/src/features/garden/GardenExperience.tsx',
    'apps/control-center/src/pages/GardenPage.tsx',
  ]),
  Object.freeze([
    'apps/control-center/src/features/garden/garden-canvas-renderer.ts',
    'apps/control-center/src/features/garden/GardenCanvas.tsx',
    'apps/control-center/src/features/garden/GardenIllustration.tsx',
  ]),
]);

export const BASELINE_COGNITION_INHERITANCE = Object.freeze([
  'apps/core/src/modules/cognition/cognition-admission-orchestrator.ts:CognitionAdmissionOrchestrator>CognitionAutomaticCoverage',
  'apps/core/src/modules/cognition/cognition-direct-command-pipeline.ts:CognitionDirectCommandPipeline>CognitionAdmissionOrchestrator',
  'apps/core/src/modules/cognition/cognition-explicit-pipeline.ts:CognitionExplicitPipeline>CognitionDirectCommandPipeline',
  'apps/core/src/modules/cognition/cognition.ts:Cognition>CognitionExplicitPipeline',
]);

export const BASELINE_GET_WRITE_CALLS = Object.freeze([
  'apps/core/src/adapters/loopback-http/source-cognition-routes.ts:synchronizeForRead',
  'apps/core/src/support/read-models/cognition-hive-read-model.ts:ensureProject',
  'apps/core/src/support/read-models/cognition-hive-read-model.ts:rebuildProject',
  'apps/core/src/support/read-models/read-model-maintenance.ts:synchronizeForRead',
]);

export const BASELINE_LIVE_LEGACY_PATHS = Object.freeze([
  'apps/core/src/adapters/sqlite/backup-restore-support.ts',
  'apps/core/src/adapters/sqlite/connector-inbox-repository.ts',
  'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts',
  'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
  'apps/core/src/gateway/local-agent-gateway/connector-capture-lifecycle.ts',
  'apps/core/src/modules/agent-runtime/agent-runtime.ts',
  'apps/core/src/modules/data-lifecycle/data-lifecycle.ts',
  'apps/core/src/modules/source-evidence/source-evidence-contract.ts',
  'apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts',
  'apps/core/src/modules/source-evidence/source-evidence.ts',
]);

export const BASELINE_LARGE_FILE_CEILINGS = Object.freeze({
  'apps/core/src/modules/source-evidence/source-evidence.ts': 1_378,
  'apps/core/src/gateway/local-agent-gateway/local-agent-gateway.ts': 1_345,
  'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts': 1_335,
  'apps/core/src/modules/data-lifecycle/data-lifecycle.ts': 1_124,
  'apps/core/src/adapters/sqlite/backup-restore-support.ts': 1_104,
  'apps/core/src/adapters/sqlite/source-evidence-repository.ts': 1_009,
  'apps/core/src/adapters/loopback-http/control-center-contract.ts': 1_000,
  'apps/core/src/modules/cognition/cognition-admission-orchestrator.ts': 978,
  'apps/control-center/src/api/control-center-client.ts': 973,
  'apps/core/src/composition/installer.ts': 969,
  'apps/core/src/modules/cognition/cognition.ts': 957,
  'apps/core/src/composition/root.ts': 889,
  'apps/core/src/adapters/sqlite/cognition-operation-store.ts': 880,
  'apps/core/src/modules/user-control/user-control.ts': 827,
});

export const BASELINE_FOCUSED_RUNTIME_DEPENDENCIES = Object.freeze([
  'apps/codex-connector/src/core-client.test.ts>@sapilume/contracts/connector-contract',
  'apps/codex-connector/src/hook-preflight.test.ts>@sapilume/contracts/connector-contract',
  'apps/codex-connector/src/hook-session-start.test.ts>@sapilume/contracts/connector-contract',
  'apps/codex-connector/src/hook-session-start.test.ts>@sapilume/contracts/runtime-descriptor',
  'apps/codex-connector/src/mcp-main.test.ts>@sapilume/contracts/connector-contract',
  'apps/control-center/src/features/settings/configuration-presentations.test.ts>@sapilume/core/control-center-contract',
  'apps/core/src/adapters/loopback-http/server.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/composition/core-stack.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/composition/credential-ownership.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/composition/installer.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/composition/installer.test.ts>@sapilume/contracts/credential-account',
  'apps/core/src/composition/root.test.ts>@sapilume/contracts/credential-account',
  'apps/core/src/gateway/local-agent-gateway/agent-runtime-seam.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/connector-events.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/conversation-commit-hook.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/cross-slice-root-regressions.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/exchange-preflight.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/hygiene-scan.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/local-agent-gateway-handshake.test.ts>@sapilume/contracts/connector-contract',
  'apps/core/src/gateway/local-agent-gateway/local-agent-gateway.test.ts>@sapilume/contracts/connector-contract',
]);

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function isTestPath(path) {
  return path.startsWith('tests/') || path.includes('/test-fixtures/') || path.includes('/test-support/') ||
    path.includes('/performance/') || /\.(?:integration|test|spec)\.[^.]+$/.test(path);
}

export function isProductionPath(path) {
  return /^(?:apps|packages)\/[^/]+\/src\//.test(path) && TEXT_EXTENSIONS.has(extname(path)) && !isTestPath(path);
}

function ownerFor(path) {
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

export function moduleSpecifiers(source) {
  const values = new Set();
  for (const pattern of [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of source.matchAll(pattern)) if (match[1]) values.add(match[1]);
  }
  return [...values];
}

function workspaceExports(files) {
  const targets = new Map();
  for (const [path, text] of Object.entries(files)) {
    if (!/^(?:apps|packages)\/[^/]+\/package\.json$/.test(path)) continue;
    const definition = JSON.parse(text);
    if (typeof definition.name !== 'string' || definition.exports === null || typeof definition.exports !== 'object') continue;
    for (const [subpath, entry] of Object.entries(definition.exports)) {
      const types = entry !== null && typeof entry === 'object' ? entry.types : null;
      const runtime = entry !== null && typeof entry === 'object' ? entry.import : null;
      if (typeof types !== 'string') continue;
      const specifier = subpath === '.' ? definition.name : `${definition.name}/${subpath.replace(/^\.\//, '')}`;
      targets.set(specifier, {
        source: posix.normalize(posix.join(posix.dirname(path), types)),
        runtime: typeof runtime === 'string' ? posix.normalize(posix.join(posix.dirname(path), runtime)) : null,
      });
    }
  }
  return targets;
}

function resolveImport(importer, specifier, known, exports) {
  if (!specifier.startsWith('.')) return exports.get(specifier)?.source ?? null;
  const raw = posix.normalize(posix.join(posix.dirname(importer), specifier));
  const candidates = raw.endsWith('.js')
    ? [`${raw.slice(0, -3)}.ts`, `${raw.slice(0, -3)}.tsx`]
    : raw.endsWith('.mjs')
      ? [`${raw.slice(0, -4)}.mts`]
    : [raw, `${raw}.ts`, `${raw}.tsx`, posix.join(raw, 'index.ts'), posix.join(raw, 'index.tsx')];
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

function cyclicComponents(graph) {
  let cursor = 0;
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const active = new Set();
  const components = [];
  const visit = (node) => {
    indices.set(node, cursor);
    low.set(node, cursor);
    cursor += 1;
    stack.push(node);
    active.add(node);
    for (const target of graph.get(node) ?? []) {
      if (!indices.has(target)) {
        visit(target);
        low.set(node, Math.min(low.get(node), low.get(target)));
      } else if (active.has(target)) {
        low.set(node, Math.min(low.get(node), indices.get(target)));
      }
    }
    if (low.get(node) !== indices.get(node)) return;
    const component = [];
    let member;
    do {
      member = stack.pop();
      active.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1 || graph.get(node)?.includes(node)) components.push(sorted(component));
  };
  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
  return components.sort((left, right) => left.join('\0').localeCompare(right.join('\0')));
}

function dependencyInventory(files, productionPaths) {
  const sourcePaths = productionPaths.filter((path) => SOURCE_EXTENSIONS.has(extname(path)));
  const known = new Set(sourcePaths);
  const exports = workspaceExports(files);
  const graph = new Map();
  let workspaceEdges = 0;
  for (const path of sourcePaths) {
    const dependencies = new Map();
    for (const specifier of moduleSpecifiers(files[path])) {
      const target = resolveImport(path, specifier, known, exports);
      if (target === null || !known.has(target)) continue;
      dependencies.set(target, !specifier.startsWith('.'));
    }
    workspaceEdges += [...dependencies.values()].filter(Boolean).length;
    graph.set(path, [...dependencies.keys()]);
  }
  return {
    files: graph.size,
    edges: [...graph.values()].reduce((sum, values) => sum + values.length, 0),
    workspaceEdges,
    sccs: cyclicComponents(graph),
  };
}

function projectInventory(files, productionPaths) {
  const byOwner = {};
  const paths = [];
  for (const path of productionPaths) {
    const occurrences = [...files[path].matchAll(PROJECT_TOKEN)].length;
    if (occurrences === 0) continue;
    const owner = ownerFor(path);
    const entry = byOwner[owner] ?? { files: 0, occurrences: 0 };
    byOwner[owner] = { files: entry.files + 1, occurrences: entry.occurrences + occurrences };
    paths.push({ path, owner, occurrences });
  }
  return {
    fileCount: paths.length,
    occurrenceCount: paths.reduce((sum, entry) => sum + entry.occurrences, 0),
    digest: createHash('sha256').update(JSON.stringify(paths)).digest('hex'),
    owners: Object.fromEntries(Object.entries(byOwner).sort(([left], [right]) => left.localeCompare(right))),
    paths,
  };
}

function migrationInventory(files) {
  const active = Object.keys(files).flatMap((path) => {
    const match = /^db\/(migrations|global-migrations)\/(\d{4})_.+\.sql$/.exec(path);
    return match === null ? [] : [{ family: match[1], version: Number(match[2]), path }];
  }).sort((left, right) => left.version - right.version);
  const global = active.filter((entry) => entry.family === 'global-migrations');
  const firstGlobal = global[0];
  const firstSource = firstGlobal === undefined ? '' : files[firstGlobal.path];
  return {
    mode: global.length > 0 ? 'GLOBAL' : 'BASELINE',
    active,
    globalMetadataContract: firstGlobal === undefined ? null : (
      /sapilume-global-v1/.test(firstSource) &&
      /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?sl_schema_metadata/i.test(firstSource) &&
      /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?sl_schema_migrations/i.test(firstSource)
    ),
  };
}

function cognitionInheritance(files, productionPaths) {
  const results = [];
  const pattern = /(?:export\s+)?(?:abstract\s+)?class\s+(Cognition\w*)\s+extends\s+(Cognition\w*)/g;
  for (const path of productionPaths.filter((entry) => SOURCE_EXTENSIONS.has(extname(entry)) && entry.includes('/modules/cognition/'))) {
    for (const match of files[path].matchAll(pattern)) results.push(`${path}:${match[1]}>${match[2]}`);
  }
  return sorted(results);
}

function getWriteInventory(files, productionPaths) {
  const results = new Set();
  for (const path of productionPaths.filter((entry) => SOURCE_EXTENSIONS.has(extname(entry)))) {
    for (const name of ['synchronizeForRead', 'ensureProject', 'rebuildProject']) {
      if (new RegExp(`\\b${name}\\s*\\(`).test(files[path])) results.add(`${path}:${name}`);
    }
  }
  return sorted(results);
}

function liveLegacyInventory(files, productionPaths) {
  const pattern = /LEGACY_(?:PROJECT|UNSCOPED)|legacy.{0,80}Project|Project.{0,80}legacy/i;
  return productionPaths.filter((path) => pattern.test(files[path])).sort();
}

function lineCount(text) {
  if (text === '') return 0;
  return (text.match(/\n/g)?.length ?? 0) + (text.endsWith('\n') ? 0 : 1);
}

function largeFiles(files, productionPaths) {
  return productionPaths.filter((path) => ['.ts', '.tsx'].includes(extname(path)))
    .map((path) => ({ path, lines: lineCount(files[path]) })).filter((entry) => entry.lines > 800)
    .sort((left, right) => left.path.localeCompare(right.path));
}

function runtimeModuleSpecifiers(source, path) {
  const kind = path.endsWith('.tsx') || path.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, kind);
  const results = new Set();
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const onlyNamedTypes = named !== undefined && ts.isNamedImports(named) &&
        clause?.name === undefined && named.elements.every((element) => element.isTypeOnly);
      if (!clause?.isTypeOnly && !onlyNamedTypes) results.add(node.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      results.add(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) results.add(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...results];
}

function focusedRuntimeDependencies(files) {
  const exports = workspaceExports(files);
  const results = [];
  for (const [path, source] of Object.entries(files)) {
    if (!isTestPath(path) || !SOURCE_EXTENSIONS.has(extname(path))) continue;
    for (const specifier of runtimeModuleSpecifiers(source, path)) {
      const target = exports.get(specifier);
      if (target?.runtime?.includes('/dist/')) results.push(`${path}>${specifier}`);
    }
  }
  return sorted(new Set(results));
}

function performanceInventory(files) {
  const core = Object.keys(files).filter((path) => path.startsWith('apps/core/performance/') && /\.test\.ts$/.test(path));
  const browser = Object.keys(files).filter((path) => path.startsWith('tests/performance/') && /\.spec\.ts$/.test(path));
  const all = [...core, ...browser];
  const source = Object.keys(files).filter((path) => path.startsWith('apps/core/performance/') || path.startsWith('tests/performance/'))
    .map((path) => files[path]).join('\n');
  const declaredCases = all.map((path) => files[path]).join('\n').match(/\b(?:it|test)\s*\(/g)?.length ?? 0;
  return {
    mode: 'BASELINE',
    coreFiles: core.length,
    browserFiles: browser.length,
    declaredCases,
    contextBatches: /const BATCH_COUNT = 10;/.test(source) ? 10 : null,
    runtimeCases: declaredCases + (/const BATCH_COUNT = 10;/.test(source) ? 9 : 0),
    forbiddenFocus: /\.(?:only|skip)\s*\(|\b(?:it|test|describe)\.(?:only|skip)\s*\(/.test(source),
    corpus: {
      sources300k: /300_?000/.test(source),
      evidence500k: /500_?000/.test(source),
      operations250k: /250_?000/.test(source),
      revisions200k: /200_?000/.test(source),
    },
    limitations: {
      hiveHasNoLatencyAssertion: /initialMs:\s*expect\.any\(Number\)/.test(source),
      contextBypassesDeadline: source.includes('Number.MAX_SAFE_INTEGER'),
      seedsFinalTables: /INSERT INTO (?:se_sources|se_evidence_spans|cg_operations|cg_revisions|rm_|cg_hive_|fts_)/.test(source),
    },
  };
}

export function analyzeRepository(files) {
  const productionPaths = sorted(Object.keys(files).filter(isProductionPath));
  const migrations = migrationInventory(files);
  const performance = performanceInventory(files);
  performance.mode = migrations.mode;
  return {
    migrations,
    projects: projectInventory(files, productionPaths),
    dependencies: dependencyInventory(files, productionPaths),
    getWrites: getWriteInventory(files, productionPaths),
    liveLegacy: liveLegacyInventory(files, productionPaths),
    cognitionInheritance: cognitionInheritance(files, productionPaths),
    largeFiles: largeFiles(files, productionPaths),
    focusedRuntimeDependencies: focusedRuntimeDependencies(files),
    performance,
  };
}

export function validateGovernance(files) {
  const failures = [];
  let definition;
  try {
    definition = JSON.parse(files['package.json']);
  } catch {
    return ['governance: package.json is missing or invalid'];
  }
  if (definition.scripts?.['check:gcs-cutover'] !== undefined) {
    failures.push('governance: retired check:gcs-cutover remains an active package script');
  }
  if (definition.scripts?.['check:f1-standing'] !== undefined) {
    failures.push('governance: historical check:f1-standing remains an active package script');
  }
  const activeCommands = Object.values(definition.scripts ?? {}).join('\n');
  if (/check-global-cognition-cutover|check-f1-standing/.test(activeCommands)) {
    failures.push('governance: an active package command still invokes a historical verifier');
  }
  if (definition.scripts?.['check:p1-global-invariants'] !==
    'node --test scripts/check-p1-global-invariants.test.mjs && node scripts/check-p1-global-invariants.mjs') {
    failures.push('governance: check:p1-global-invariants package entry is missing or changed');
  }
  for (const path of ['README.md', 'AGENTS.md']) {
    if (/check:gcs-cutover|check:f1-standing|GCS_01_NOT_STARTED/.test(files[path] ?? '')) {
      failures.push(`governance: ${path} still presents retired GCS-01 as active`);
    }
  }
  return failures;
}

function isSubset(actual, allowed) {
  const allowedKeys = new Set(allowed.map((value) => JSON.stringify(value)));
  return actual.every((value) => allowedKeys.has(JSON.stringify(value)));
}

export function validateAnalysis(analysis) {
  const failures = [];
  const global = analysis.migrations.mode === 'GLOBAL';
  const entries = analysis.migrations.active;
  const expectedFamily = global ? 'global-migrations' : 'migrations';
  const expectedLast = global ? entries.length : 39;
  if (entries.some((entry) => entry.family !== expectedFamily)) failures.push('schema: active migration families are mixed');
  if (!same(entries.map((entry) => entry.version), Array.from({ length: expectedLast }, (_, index) => index + 1))) {
    failures.push(`schema: ${expectedFamily} ledger is not continuous 0001..${String(expectedLast).padStart(4, '0')}`);
  }
  if (global) {
    const first = entries[0]?.path;
    if (first === undefined) failures.push('schema: global family has no migrations');
    if (!analysis.migrations.globalMetadataContract) failures.push('schema: global 0001 lacks family and checksum ledger metadata');
    if (analysis.projects.occurrenceCount > 0) failures.push('project: active global production still contains Project authority');
    if (analysis.dependencies.sccs.length > 0) failures.push('imports: global production graph contains SCCs');
    if (analysis.getWrites.length > 0) failures.push('http: global production retains request-side read repair');
    if (analysis.liveLegacy.length > 0) failures.push('legacy: global production retains live Project compatibility');
    if (analysis.cognitionInheritance.length > 0) failures.push('cognition: global production retains orchestration inheritance');
    if (analysis.largeFiles.length > 0) failures.push('size: global production contains files above 800 lines');
    if (analysis.focusedRuntimeDependencies.length > 0) failures.push('tests: focused tests depend on workspace dist runtime');
  } else {
    for (const [owner, actual] of Object.entries(analysis.projects.owners)) {
      const ceiling = BASELINE_PROJECT_CEILINGS[owner];
      if (ceiling === undefined || actual.files > ceiling.files || actual.occurrences > ceiling.occurrences) {
        failures.push(`project: ${owner} exceeded baseline ceiling`);
      }
    }
    if (!isSubset(analysis.dependencies.sccs, BASELINE_SCCS)) failures.push('imports: new or changed production SCC');
    if (!isSubset(analysis.getWrites, BASELINE_GET_WRITE_CALLS)) failures.push('http: new request-side read repair call');
    if (!isSubset(analysis.liveLegacy, BASELINE_LIVE_LEGACY_PATHS)) failures.push('legacy: new live Project compatibility path');
    if (!isSubset(analysis.cognitionInheritance, BASELINE_COGNITION_INHERITANCE)) failures.push('cognition: new or changed orchestration inheritance');
    for (const { path, lines } of analysis.largeFiles) {
      const ceiling = BASELINE_LARGE_FILE_CEILINGS[path];
      if (ceiling === undefined || lines > ceiling) failures.push(`size: ${path} has ${lines} lines above its baseline ceiling`);
    }
    if (!isSubset(analysis.focusedRuntimeDependencies, BASELINE_FOCUSED_RUNTIME_DEPENDENCIES)) {
      failures.push('tests: new focused-test workspace dist dependency');
    }
  }
  if (analysis.performance.forbiddenFocus) failures.push('performance: only/skip is forbidden');
  if (!global) {
    if (analysis.performance.coreFiles !== 2 || analysis.performance.browserFiles !== 1 ||
      analysis.performance.declaredCases !== 3 || analysis.performance.contextBatches !== 10 ||
      analysis.performance.runtimeCases !== 12) failures.push('performance: baseline runner denominator changed');
    if (Object.values(analysis.performance.corpus).some((present) => !present)) failures.push('performance: fixed corpus denominator missing');
  }
  return failures;
}
