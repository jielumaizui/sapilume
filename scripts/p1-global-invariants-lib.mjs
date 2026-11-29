import { createHash } from 'node:crypto';
import { extname, posix } from 'node:path';
import * as ts from 'typescript/unstable/ast';
import { analyzeContextContract } from './p1-global-context-invariants.mjs';
import {
  BASELINE_COGNITION_INHERITANCE,
  BASELINE_FOCUSED_RUNTIME_DEPENDENCIES,
  BASELINE_GET_WRITE_CALLS,
  BASELINE_LARGE_FILE_CEILINGS,
  BASELINE_LIVE_LEGACY_PATHS,
  BASELINE_PROJECT_CEILINGS,
  BASELINE_SCCS,
  INVARIANT_COMMAND,
} from './p1-global-invariants-baseline.mjs';
import { performanceRuntimeConfig } from './p1-global-performance-runtime.mjs';
import { analyzeReadModelContracts } from './p1-global-read-model-invariants.mjs';
import { analyzeSourceContract } from './p1-global-source-invariants.mjs';
import { PRODUCTION_SOURCE_FILE_LINE_LIMIT } from './source-quality-policy.mjs';
import { parseSource } from './typescript-syntax.mjs';

// Match the retired Project domain authority, not ordinary projection vocabulary
// or a native Agent filesystem segment passed to node:path.
// The negative lookaheads keep the gate usable in Support/read-model code while
// the remaining branches still catch Project, projects, project_id, projectId,
// ProjectDecision and their SCREAMING_SNAKE_CASE forms.
const PROJECT_TOKEN = new RegExp(
  [
    '\\b(?:Project(?!ion|ing|ed|able)(?:s|[A-Z0-9_][A-Za-z0-9_]*)?',
    '|project(?!ion|ing|ed|able)(?:s|_[A-Za-z0-9_]+|[A-Z][A-Za-z0-9_]*)?',
    '|PROJECT(?:S|_[A-Z0-9_]+)?)\\b',
  ].join(''),
  'g',
);
const SOURCE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx']);
const LARGE_FILE_EXTENSIONS = new Set([...SOURCE_EXTENSIONS, '.c', '.cc', '.cpp', '.h', '.hpp']);
const TEXT_EXTENSIONS = new Set([...LARGE_FILE_EXTENSIONS, '.css', '.json']);
const RETIRED_PROJECT_RESET_PATHS = [
  'apps/core/src/composition/installation-reset.ts',
  'apps/core/src/composition/installation-reset-contract.ts',
  'apps/core/src/composition/installation-reset-native-action.ts',
];
const TAVILY_ADAPTER_PATH = 'apps/core/src/adapters/external-search/tavily-search-adapter.ts';

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function isTestPath(path) {
  return (
    path.startsWith('tests/') ||
    path.includes('/test-fixtures/') ||
    path.includes('/test-support/') ||
    path.includes('/performance/') ||
    /\.(?:integration|test|spec)\.[^.]+$/.test(path)
  );
}

export function isProductionPath(path) {
  const productionRoot = /^(?:apps|packages)\/[^/]+\/src\//.test(path) || /^packages\/agent-connector-bridge\/native\//.test(path);
  return productionRoot && TEXT_EXTENSIONS.has(extname(path)) && !isTestPath(path);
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

function projectOccurrences(path, source) {
  if (!SOURCE_EXTENSIONS.has(extname(path))) return [...source.matchAll(PROJECT_TOKEN)].length;
  const sourceFile = parseSource(path, source).source;
  let occurrences = 0;
  const count = (text) => {
    occurrences += [...text.matchAll(PROJECT_TOKEN)].length;
  };
  const isFilesystemPathSegment = (node) => {
    if (!(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) || node.text !== 'projects' || !ts.isCallExpression(node.parent)) return false;
    const expression = node.parent.expression;
    return (
      (ts.isIdentifier(expression) && (expression.text === 'join' || expression.text === 'resolve')) ||
      (ts.isPropertyAccessExpression(expression) && (expression.name.text === 'join' || expression.name.text === 'resolve'))
    );
  };
  const isTavilyPlan = (node) => {
    if (path !== TAVILY_ADAPTER_PATH || !ts.isStringLiteral(node) || node.text !== 'project') return false;
    const plans = node.parent;
    const set = plans.parent;
    const declaration = set.parent;
    return (
      ts.isArrayLiteralExpression(plans) &&
      ts.isNewExpression(set) &&
      ts.isIdentifier(set.expression) &&
      set.expression.text === 'Set' &&
      set.arguments?.[0] === plans &&
      ts.isVariableDeclaration(declaration) &&
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === 'INCLUDED_PLANS'
    );
  };
  const visit = (node) => {
    if (
      (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)) &&
      !isFilesystemPathSegment(node) &&
      !isTavilyPlan(node)
    ) {
      count(node.text);
    }
    // Comments and regular-expression literals are deliberately excluded: they
    // cannot carry runtime authority. Identifiers, object keys, routes, SQL and
    // user-visible strings remain in the denominator.
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return occurrences;
}

function retiredProjectResetClassifier(files, productionPaths) {
  const paths = RETIRED_PROJECT_RESET_PATHS.filter((path) => productionPaths.includes(path));
  if (paths.length === 0) return { paths, valid: true, projectOccurrences: 0, familyReferences: 0, markerReferences: 0 };
  const [source, contract, nativeAction] = RETIRED_PROJECT_RESET_PATHS.map((path) => files[path] ?? '');
  const authorityCounts = RETIRED_PROJECT_RESET_PATHS.map((path) => projectOccurrences(path, files[path] ?? ''));
  const familyCounts = [source, contract, nativeAction].map((part) => part.match(/retired-project-family/gu)?.length ?? 0);
  const markerReferences = source.match(/objects\.has\('uc_projects'\)/gu)?.length ?? 0;
  const exactFamily = contract.includes("'retired-project-family' | 'sapilume-global-v1'");
  const exactClassifier = /!objects\.has\('uc_projects'\)\s*\|\|\s*objects\.has\('sl_schema_metadata'\)\s*\|\|\s*objects\.has\('sl_schema_migrations'\)/u.test(
    source,
  );
  const exactServiceDispatch =
    source.includes("const retired = plan.sourceFamily === 'retired-project-family'") &&
    source.includes('const current = retired ? legacyServiceDescriptor(owners.layout) : stableCoreServiceDescriptor(owners.layout)') &&
    source.includes('const descriptor = retired ? { ...current, programArguments:') &&
    source.includes('[plan.service.programExecutable, ...current.programArguments.slice(1)] } : current');
  const exactEffectDispatch = nativeAction.includes(
    "plan.sourceFamily === 'retired-project-family' ? owners.legacyExternalEffects : owners.managedExternalEffects",
  );
  const cleanupDispatch = [
    "if (plan.sourceFamily === 'retired-project-family') await effects.removeRetired([effect], context);",
    "else if (recordSettlement) await effects.remove([effect], context, () => progress.write({ pending: { kind: 'EFFECT_SETTLED', index } }));",
    'else await effects.remove([effect], context);',
  ].join(' ');
  const exactRetiredCleanupDispatch =
    nativeAction.replace(/\s+/gu, ' ').includes(cleanupDispatch) &&
    nativeAction.includes('const recordSettlement = canRecordRemovalSettlement(plan, index);') &&
    nativeAction.includes("if (process.platform !== 'darwin' || plan.sourceFamily !== 'sapilume-global-v1') return false;") &&
    nativeAction.includes('installationId: plan.installationId,') &&
    nativeAction.includes("progress.write({ forwardOnly: true, pending: { kind: 'EFFECT', index } });") &&
    source.includes(
      'await finishResetNativeCleanup(plan, owners, descriptorFor(plan, owners), published, progress ?? createResetProgress(plan, published), recovery);',
    ) &&
    source.includes('await finishResetNativeCleanup(planned, input, descriptorFor(planned, input), published, progress);');
  return {
    paths,
    valid:
      paths.length === RETIRED_PROJECT_RESET_PATHS.length &&
      authorityCounts.join(',') === '2,1,2' &&
      familyCounts.join(',') === '2,1,2' &&
      markerReferences === 1 &&
      exactFamily &&
      exactClassifier &&
      contract.includes("nextState: 'READY_FOR_FRESH_INSTALL'") &&
      exactServiceDispatch &&
      exactEffectDispatch &&
      exactRetiredCleanupDispatch,
    projectOccurrences: authorityCounts.reduce((total, value) => total + value, 0),
    familyReferences: familyCounts.reduce((total, value) => total + value, 0),
    markerReferences,
  };
}

export function moduleSpecifiers(source) {
  const values = new Set();
  for (const pattern of [/\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g]) {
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
    const occurrences = projectOccurrences(path, files[path]);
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
  const active = Object.keys(files)
    .flatMap((path) => {
      const match = /^db\/(migrations|global-migrations)\/(\d{4})_.+\.sql$/.exec(path);
      return match === null ? [] : [{ family: match[1], version: Number(match[2]), path }];
    })
    .sort((left, right) => left.version - right.version);
  const global = active.filter((entry) => entry.family === 'global-migrations');
  const firstGlobal = global[0];
  const firstSource = firstGlobal === undefined ? '' : files[firstGlobal.path];
  return {
    mode: global.length > 0 ? 'GLOBAL' : 'BASELINE',
    active,
    globalMetadataContract:
      firstGlobal === undefined
        ? null
        : /sapilume-global-v1/.test(firstSource) &&
          /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?sl_schema_metadata/i.test(firstSource) &&
          /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?sl_schema_migrations/i.test(firstSource),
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
  const pattern = new RegExp(
    [
      'LEGACY_(?:PROJECT|UNSCOPED)|legacy.{0,80}Project(?!ion|ing|ed|able)',
      '|Project(?!ion|ing|ed|able).{0,80}legacy|legacyInstallationAccount',
      '|clearLegacyBootstrapCredential|migrateBindingCredentialOwnership',
      '|legacyMarkerId|ensureBootstrapCredential',
    ].join(''),
    'i',
  );
  return productionPaths.filter((path) => pattern.test(files[path])).sort();
}

function lineCount(text) {
  if (text === '') return 0;
  return (text.match(/\n/g)?.length ?? 0) + (text.endsWith('\n') ? 0 : 1);
}

function largeFiles(files, productionPaths) {
  return productionPaths
    .filter((path) => LARGE_FILE_EXTENSIONS.has(extname(path)))
    .map((path) => ({ path, lines: lineCount(files[path]) }))
    .filter((entry) => entry.lines > PRODUCTION_SOURCE_FILE_LINE_LIMIT)
    .sort((left, right) => left.path.localeCompare(right.path));
}

function sourceAliasEntries(source) {
  const sourceFile = parseSource('vitest.workspace-source-aliases.ts', source).source;
  const aliases = new Map();
  const visit = (node) => {
    if (ts.isArrayLiteralExpression(node) && node.elements.length === 2 && node.elements.every((element) => ts.isStringLiteral(element))) {
      const [specifier, target] = node.elements;
      aliases.set(specifier.text, target.text);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return aliases;
}

function callsWorkspaceSourceAliases(source, path) {
  const sourceFile = parseSource(path, source).source;
  let imported = false;
  let called = false;
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.endsWith('/vitest.workspace-source-aliases.js')) {
      imported = true;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'workspaceSourceAliases') {
      called = true;
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return imported && called;
}

function focusedRuntimeDependencies(files) {
  const exports = workspaceExports(files);
  const results = [];
  const aliases = sourceAliasEntries(files['vitest.workspace-source-aliases.ts'] ?? '');
  for (const [specifier, target] of exports) {
    if (!target.runtime?.includes('/dist/')) continue;
    if (aliases.get(specifier) !== target.source) {
      results.push(`vitest.workspace-source-aliases.ts>${specifier}`);
    }
  }
  for (const [root, config] of [
    ['apps/codex-connector/', 'apps/codex-connector/vitest.config.ts'],
    ['apps/control-center/', 'apps/control-center/vitest.config.ts'],
    ['apps/core/', 'apps/core/vitest.config.ts'],
  ]) {
    const hasFocusedTests = Object.keys(files).some((path) => path.startsWith(root) && isTestPath(path));
    if (hasFocusedTests && !callsWorkspaceSourceAliases(files[config] ?? '', config)) {
      results.push(`${config}>vitest.workspace-source-aliases.ts`);
    }
  }
  for (const config of ['apps/core/vitest.macos-real.config.ts']) {
    if (files[config] !== undefined && !callsWorkspaceSourceAliases(files[config], config)) {
      results.push(`${config}>vitest.workspace-source-aliases.ts`);
    }
  }
  return sorted(new Set(results));
}

function performanceInventory(files) {
  const core = Object.keys(files).filter((path) => path.startsWith('apps/core/performance/') && /\.test\.ts$/.test(path));
  const browser = Object.keys(files).filter((path) => path.startsWith('tests/performance/') && /\.spec\.ts$/.test(path));
  const all = [...core, ...browser];
  const source = Object.keys(files)
    .filter((path) => path.startsWith('apps/core/performance/') || path.startsWith('tests/performance/'))
    .map((path) => files[path])
    .join('\n');
  const performanceCases = all.map((path) => files[path]).join('\n');
  const declaredCases = (performanceCases.match(/\b(?:it|test)\s*\(/g)?.length ?? 0) + (performanceCases.match(/\b(?:it|test)\.runIf\s*\(/g)?.length ?? 0);
  const contextPerformance = files['apps/core/performance/p1-global-context.test.ts'] ?? '';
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
      contextBypassesDeadline: contextPerformance.includes('Number.MAX_SAFE_INTEGER'),
      seedsFinalTables: new RegExp(
        [
          'INSERT INTO app_(?:source_library_rows|source_metadata_fts|cognition_workshop_rows',
          '|workshop_fts|cognition_hive_cells|cognition_hive_edges|cognition_fts|garden_summary)',
        ].join(''),
      ).test(source),
    },
    sourceContract: analyzeSourceContract(files, isProductionPath),
    contextContract: analyzeContextContract(files, isProductionPath),
    ...analyzeReadModelContracts(files),
  };
}

export function analyzeRepository(files) {
  const productionPaths = sorted(Object.keys(files).filter(isProductionPath));
  const migrations = migrationInventory(files);
  const retiredProjectReset = retiredProjectResetClassifier(files, productionPaths);
  const authorityPaths =
    migrations.mode === 'GLOBAL' && retiredProjectReset.valid ? productionPaths.filter((path) => !retiredProjectReset.paths.includes(path)) : productionPaths;
  const performance = performanceInventory(files);
  performance.mode = migrations.mode;
  return {
    migrations,
    retiredProjectReset,
    projects: projectInventory(files, authorityPaths),
    dependencies: dependencyInventory(files, productionPaths),
    getWrites: getWriteInventory(files, productionPaths),
    liveLegacy: liveLegacyInventory(files, authorityPaths),
    cognitionInheritance: cognitionInheritance(files, productionPaths),
    largeFiles: largeFiles(files, productionPaths),
    focusedRuntimeDependencies: focusedRuntimeDependencies(files),
    performanceRuntimeConfig: performanceRuntimeConfig(files),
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
  if (definition.scripts?.['check:p1-global-invariants'] !== INVARIANT_COMMAND) {
    failures.push('governance: check:p1-global-invariants package entry is missing or changed');
  }
  const invariantSource = files['scripts/p1-global-invariants-lib.mjs'] ?? '';
  const forbiddenStaticBehaviorClaims = ['test', 'route', 'e2e'].map((prefix) => `${prefix}Proof`);
  if (forbiddenStaticBehaviorClaims.some((claim) => invariantSource.includes(claim))) {
    failures.push('governance: static P2 inventory must not label source tokens as behavior proof');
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
  if (
    !same(
      entries.map((entry) => entry.version),
      Array.from({ length: expectedLast }, (_, index) => index + 1),
    )
  ) {
    failures.push(`schema: ${expectedFamily} ledger is not continuous 0001..${String(expectedLast).padStart(4, '0')}`);
  }
  if (global) {
    const first = entries[0]?.path;
    if (first === undefined) failures.push('schema: global family has no migrations');
    if (!analysis.migrations.globalMetadataContract) failures.push('schema: global 0001 lacks family and checksum ledger metadata');
    if (!analysis.retiredProjectReset.valid) failures.push('project: retired-family reset escaped its exact destructive classifier');
    if (analysis.projects.occurrenceCount > 0) failures.push('project: active global production still contains Project authority');
    if (analysis.dependencies.sccs.length > 0) failures.push('imports: global production graph contains SCCs');
    if (analysis.getWrites.length > 0) failures.push('http: global production retains request-side read repair');
    if (analysis.liveLegacy.length > 0) failures.push('legacy: global production retains live Project compatibility');
    if (analysis.cognitionInheritance.length > 0) failures.push('cognition: global production retains orchestration inheritance');
    if (analysis.largeFiles.length > 0) {
      failures.push(`size: global production contains files above ${PRODUCTION_SOURCE_FILE_LINE_LIMIT} lines`);
    }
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
  if (!analysis.performanceRuntimeConfig) failures.push('tests: performance config must retain its isolated built/native runtime contract');
  if (analysis.performance.forbiddenFocus) failures.push('performance: only/skip is forbidden');
  if (analysis.performance.limitations.seedsFinalTables) {
    failures.push('performance: final read-model tables must be populated through their production owners');
  }
  if (global && entries.some((entry) => entry.version >= 2)) {
    const source = analysis.performance.sourceContract;
    if (!source.runnerCases || source.runnerTitleFilter || !source.executableCases) {
      failures.push('performance: P1R-05 Source runner can skip or select zero cases');
    }
    if (!source.corpus) failures.push('performance: P1R-05 Source corpus denominator changed');
    if (!source.mutationProof) failures.push('performance: P1R-05 Source mutation proof is incomplete');
    if (!source.cascadeConfirmGate) failures.push('performance: 10k cascade confirm gate is missing or widened');
    if (!source.platformBudgetGate) failures.push('performance: Source platform budget gate is missing or widened');
    if (!source.completeMetricEvidence) failures.push('performance: P1R-05 Source performance evidence can fail fast');
    if (!source.byteOwner) failures.push('source: P1R-05 byte owner or batched import path regressed');
    if (!source.exactQuoteOwner) failures.push('source: P1R-05 exact-quote scan path returned');
    if (!source.foregroundScheduling) {
      failures.push('performance: interactive Source work no longer yields MAINTENANCE fairly at the canonical runner');
    }
    if (!source.startupScheduling) {
      failures.push('runtime: synchronous MAINTENANCE catch-up can delay the bound Core surface');
    }
  }
  if (global && entries.some((entry) => entry.version >= 8)) {
    const scope = analysis.performance.sourceContract.scopeV2Contract;
    if (!scope.migration) failures.push('scope: 0008 tagged scope_json rebuild or null-wildcard backfill regressed');
    if (!scope.contract) failures.push('scope: DataUseScope tagged-dimension contract regressed');
  }
  if (global && entries.some((entry) => entry.version >= 9)) {
    const representation = analysis.performance.sourceContract.representationContract;
    if (!representation.migration) failures.push('representation: 0009 representation contract regressed');
    if (!representation.contract) {
      failures.push('representation: parser registry or same-transaction representation write regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 10)) {
    const office = analysis.performance.sourceContract.officeWorker;
    if (!office.parseLibrariesOnlyInWorker) {
      failures.push('office: a parsing library is imported outside the office worker');
    }
    if (!office.workerCapabilityStructure) {
      failures.push('office: capability sandbox production composition regressed');
    }
    if (!office.boundedStaging) failures.push('office: staged temp-file or IPC byte contract regressed');
    if (!office.deadlineBreakerAndMemory) {
      failures.push('office: deadline, crash breaker, memory cap or minimal env regressed');
    }
    if (!office.parserSafetyBudgets) failures.push('office: parser safety budgets changed');
    if (!office.honestRejection) failures.push('office: honest rejection or format truth table regressed');
    if (!office.locatorOwner) failures.push('office: native locator contract or same-transaction write regressed');
  }
  if (global && entries.some((entry) => entry.version >= 11)) {
    const directory = analysis.performance.sourceContract.directoryContract;
    if (!directory.migration) failures.push('directory: 0011 binding/entry/scan contract or scope backfill regressed');
    if (!directory.scopeDimension) {
      failures.push('directory: seventh scope dimension or DIRECTORY_SYNC kind regressed');
    }
    if (!directory.ownerWiring) failures.push('directory: owner/facade composition regressed');
    if (!directory.outcomes) failures.push('directory: seven-value reconciliation outcome truth changed');
    if (!directory.part2.httpSurface) {
      failures.push('directory: Part 2 HTTP surface or GET zero-write structure regressed');
    }
    if (!directory.part2.webSurface) {
      failures.push('directory: Part 2 Web composition regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 12)) {
    const history = analysis.performance.sourceContract.historyContract;
    if (!history.migration) failures.push('history: 0012 origin columns or history contract tables regressed');
    if (!history.originWiring) failures.push('history: origin/backfill composition regressed');
    if (!history.readerPort) failures.push('history: reader port or fidelity truth regressed');
    if (!history.ownerWiring) failures.push('history: owner/gate/facade composition regressed');
    if (!history.part2.httpSurface) {
      failures.push('history: Part 2 HTTP surface or GET zero-write structure regressed');
    }
    if (!history.part2.webSurface) {
      failures.push('history: Part 2 Web composition regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 13)) {
    const humanExport = analysis.performance.sourceContract.exportContract;
    if (!humanExport.migration) failures.push('export: 0013 export preview contract regressed');
    if (!humanExport.ownerWiring) {
      failures.push('export: owner/composer/startup composition regressed');
    }
    if (!humanExport.part2.httpSurface) {
      failures.push('export: Part 2 HTTP surface or GET zero-write structure regressed');
    }
    if (!humanExport.part2.webSurface) {
      failures.push('export: Part 2 Web composition regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 14)) {
    const modelRole = analysis.performance.sourceContract.modelRoleContract;
    if (!modelRole.migration) failures.push('model: 0014 role/destination contract or LOCAL zeroing regressed');
    if (!modelRole.contract) failures.push('model: role algebra or frozen destination policy regressed');
    if (!modelRole.ownerWiring) failures.push('model: owner/adapter/transport composition regressed');
    if (!modelRole.part2.httpSurface) {
      failures.push('model: Part 2 HTTP surface or GET zero-write regressed');
    }
    if (!modelRole.part2.webSurface) {
      failures.push('model: Part 2 Web composition regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 15)) {
    const modelDataUse = analysis.performance.sourceContract.modelDataUseContract;
    if (!modelDataUse.migration) failures.push('model: 0015 remote DataUse migration regressed');
    if (!modelDataUse.contract) failures.push('model: exact role/purpose/destination scope regressed');
    if (!modelDataUse.ownerWiring) failures.push('model: frozen grant identity or permission scope regressed');
    if (!modelDataUse.httpWeb) failures.push('model: exact grant HTTP/Web composition regressed');
    if (!modelDataUse.modelIdentity) failures.push('model: response model identity gate regressed');
  }
  if (global && entries.some((entry) => entry.version >= 16)) {
    const embeddingVector = analysis.performance.sourceContract.embeddingVectorContract;
    if (!embeddingVector.migration) failures.push('embedding: 0016 role limits or generation schema regressed');
    if (!embeddingVector.transportAndAdapter) {
      failures.push('embedding: shared transport or response validation regressed');
    }
    if (!embeddingVector.ownerGeneration) {
      failures.push('embedding: exact generation, eligibility or restore owner regressed');
    }
    if (!embeddingVector.httpWeb) failures.push('embedding: HTTP or Settings consumer regressed');
    if (!embeddingVector.noFallback) failures.push('embedding: local model or provider fallback returned');
  }
  if (global && entries.some((entry) => entry.version >= 17)) {
    const hybrid = analysis.performance.sourceContract.hybridRetrievalContract;
    if (!hybrid.migration) failures.push('retrieval: 0017 trace migration regressed');
    if (!hybrid.exactQueryGrant) failures.push('retrieval: exact Embedding Query grant fence regressed');
    if (!hybrid.filterFirstSelector) {
      failures.push('retrieval: shared filter-first selector or final owner recheck regressed');
    }
    if (!hybrid.traceAndDegradation) {
      failures.push('retrieval: trace persistence or honest child-stage degradation regressed');
    }
    if (!hybrid.performance) failures.push('performance: P2 hybrid denominator or budgets regressed');
  }
  if (global && entries.some((entry) => entry.version >= 24)) {
    const reranker = analysis.performance.sourceContract.rerankerContract;
    if (!reranker.migration) failures.push('reranker: 0024 migration contract regressed');
    if (!reranker.exactGrantAndEligibilityFence) {
      failures.push('reranker: exact grant or final eligibility fence regressed');
    }
    if (!reranker.opaqueRemoteContract) {
      failures.push('reranker: opaque remote response or canonical receipt contract regressed');
    }
    if (!reranker.webAndNoFallback) failures.push('reranker: Web composition or no-fallback contract regressed');
  }
  if (global && entries.some((entry) => entry.version >= 30)) {
    const embeddingVector = analysis.performance.sourceContract.embeddingVectorContract;
    if (!embeddingVector.terminalCredentialOwnership) {
      failures.push('installation: retained uninstall terminal credential cleanup ownership regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 3)) {
    const context = analysis.performance.contextContract;
    if (!context.runner || !context.executableDenominator) {
      failures.push('performance: P1R-06 Context runner can skip or change its denominator');
    }
    if (!context.productionPool || !context.referenceOnlyChild) {
      failures.push('context: P1R-06 readonly reference-only production child path regressed');
    }
    if (!context.budgets) failures.push('performance: P1R-06 Context budgets changed');
    if (!context.faultProof) failures.push('performance: P1R-06 Context timeout or replacement proof is incomplete');
    if (!context.atomicOwner) failures.push('context: P1R-06 atomic final recheck owner regressed');
    if (!context.exactGrantRecheck) failures.push('context: P1R-06 exact receiving-Agent grant recheck regressed');
    if (!context.timeoutOutcomeOwner) failures.push('context: Context TIMEOUT outcome owner regressed');
    if (!context.noFallback) failures.push('context: P1R-06 sync fallback or worker_threads path returned');
  }
  if (global && entries.some((entry) => entry.version >= 4)) {
    const p1r07 = analysis.performance.p1r07Contract;
    if (!p1r07.runners || !p1r07.denominator) {
      failures.push('performance: P1R-07 projection/Hive runner denominator changed');
    }
    if (!p1r07.budgets) failures.push('performance: P1R-07 projection/Hive budgets changed');
    if (!p1r07.mutationProof) failures.push('performance: P1R-07 mutation or owner-integrity proof is incomplete');
    if (!p1r07.production) failures.push('projection: P1R-07 bounded owner/cache production path regressed');
  }
  if (global && entries.some((entry) => entry.version >= 5)) {
    const p1r08 = analysis.performance.p1r08Contract;
    if (!p1r08.runner || !p1r08.denominator) {
      failures.push('performance: P1R-08 Web runner or denominator changed');
    }
    if (!p1r08.budgets) failures.push('performance: P1R-08 Web budgets changed');
    if (!p1r08.realPath) failures.push('performance: P1R-08 canonical browser proof is incomplete');
    if (!p1r08.production) failures.push('web: P1R-08 honest state, recovery or navigation owner regressed');
  }
  if (global && entries.some((entry) => entry.version >= 6)) {
    const p1r09 = analysis.performance.p1r09Contract;
    if (!p1r09.aggregateRunner) failures.push('performance: P1R-09 aggregate runner is incomplete');
    if (!p1r09.gardenPath) failures.push('projection: P1R-09 bounded Garden summary path regressed');
    if (!p1r09.gardenInterfaceState) failures.push('projection: P1R-09 Garden readiness UI contract regressed');
    if (!p1r09.gardenOwnerFacts) failures.push('projection: P1R-09 Garden canonical mutation facts regressed');
    if (!p1r09.gardenRebuild) failures.push('projection: P1R-09 Garden migration or restore rebuild regressed');
  }
  if (!global) {
    if (
      analysis.performance.coreFiles !== 2 ||
      analysis.performance.browserFiles !== 1 ||
      analysis.performance.declaredCases !== 3 ||
      analysis.performance.contextBatches !== 10 ||
      analysis.performance.runtimeCases !== 12
    )
      failures.push('performance: baseline runner denominator changed');
    if (Object.values(analysis.performance.corpus).some((present) => !present)) failures.push('performance: fixed corpus denominator missing');
  }
  return failures;
}
