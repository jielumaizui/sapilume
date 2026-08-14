import { createHash } from 'node:crypto';
import { extname, posix } from 'node:path';
import ts from 'typescript';

// Match the retired Project domain authority, not ordinary projection vocabulary.
// The negative lookaheads keep the gate usable in Support/read-model code while
// the remaining branches still catch Project, projects, project_id, projectId,
// ProjectDecision and their SCREAMING_SNAKE_CASE forms.
const PROJECT_TOKEN = /\b(?:Project(?!ion|ing|ed|able)(?:s|[A-Z0-9_][A-Za-z0-9_]*)?|project(?!ion|ing|ed|able)(?:s|_[A-Za-z0-9_]+|[A-Z][A-Za-z0-9_]*)?|PROJECT(?:S|_[A-Z0-9_]+)?)\b/g;
const SOURCE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx']);
const TEXT_EXTENSIONS = new Set([...SOURCE_EXTENSIONS, '.css', '.json']);

export const BASELINE_PROJECT_CEILINGS = Object.freeze({
  AgentRuntime: { files: 2, occurrences: 17 },
  Cognition: { files: 13, occurrences: 135 },
  CompositionPlatform: { files: 6, occurrences: 13 },
  ConnectorBridge: { files: 3, occurrences: 11 },
  ConnectorGateway: { files: 9, occurrences: 83 },
  Context: { files: 2, occurrences: 21 },
  ControlCenter: { files: 27, occurrences: 361 },
  DataLifecycle: { files: 2, occurrences: 43 },
  LoopbackHttp: { files: 15, occurrences: 190 },
  OtherProduction: { files: 4, occurrences: 29 },
  SharedContracts: { files: 2, occurrences: 23 },
  SourceEvidence: { files: 4, occurrences: 134 },
  SqliteAdapters: { files: 11, occurrences: 264 },
  SupportProjection: { files: 9, occurrences: 242 },
  UserControl: { files: 3, occurrences: 123 },
});

export const BASELINE_SCCS = Object.freeze([]);

export const BASELINE_COGNITION_INHERITANCE = Object.freeze([]);

export const BASELINE_GET_WRITE_CALLS = Object.freeze([
  'apps/core/src/adapters/loopback-http/hive-routes.ts:synchronizeForRead',
  'apps/core/src/adapters/loopback-http/sources-routes.ts:synchronizeForRead',
  'apps/core/src/adapters/loopback-http/workshop-routes.ts:synchronizeForRead',
  'apps/core/src/support/read-models/cognition-hive-read-model.ts:ensureProject',
  'apps/core/src/support/read-models/cognition-hive-read-model.ts:rebuildProject',
  'apps/core/src/support/read-models/read-model-maintenance.ts:synchronizeForRead',
]);

export const BASELINE_LIVE_LEGACY_PATHS = Object.freeze([
  'apps/core/src/adapters/sqlite/backup-restore-support.ts',
  'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts',
  'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
  'apps/core/src/modules/agent-runtime/agent-runtime.ts',
  'apps/core/src/modules/data-lifecycle/data-lifecycle.ts',
  'apps/core/src/modules/source-evidence/source-evidence-contract.ts',
  'apps/core/src/modules/source-evidence/source-evidence-persistence-contract.ts',
  'apps/core/src/modules/source-evidence/source-evidence.ts',
]);

export const BASELINE_LARGE_FILE_CEILINGS = Object.freeze({
  'apps/core/src/modules/source-evidence/source-evidence.ts': 1_378,
  'apps/core/src/adapters/sqlite/data-lifecycle-repository.ts': 1_335,
  'apps/core/src/modules/data-lifecycle/data-lifecycle.ts': 1_124,
  'apps/core/src/adapters/sqlite/backup-restore-support.ts': 1_104,
  'apps/core/src/adapters/sqlite/source-evidence-repository.ts': 1_009,
  'apps/core/src/composition/installer.ts': 969,
  'apps/core/src/modules/cognition/cognition.ts': 957,
  'apps/core/src/composition/root.ts': 889,
  'apps/core/src/adapters/sqlite/cognition-operation-store.ts': 880,
  'apps/core/src/modules/user-control/user-control.ts': 827,
});

export const BASELINE_FOCUSED_RUNTIME_DEPENDENCIES = Object.freeze([]);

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

function projectOccurrences(path, source) {
  if (!SOURCE_EXTENSIONS.has(extname(path))) return [...source.matchAll(PROJECT_TOKEN)].length;
  const kind = path.endsWith('.tsx') || path.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, kind);
  let occurrences = 0;
  const count = (text) => {
    occurrences += [...text.matchAll(PROJECT_TOKEN)].length;
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isJsxText(node)) count(node.text);
    // Comments and regular-expression literals are deliberately excluded: they
    // cannot carry runtime authority. Identifiers, object keys, routes, SQL and
    // user-visible strings remain in the denominator.
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return occurrences;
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
  const pattern = /LEGACY_(?:PROJECT|UNSCOPED)|legacy.{0,80}Project|Project.{0,80}legacy|legacyInstallationAccount|clearLegacyBootstrapCredential|migrateBindingCredentialOwnership|legacyMarkerId|ensureBootstrapCredential/i;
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

function sourceAliasEntries(source) {
  const sourceFile = ts.createSourceFile(
    'vitest.workspace-source-aliases.ts',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const aliases = new Map();
  const visit = (node) => {
    if (
      ts.isArrayLiteralExpression(node) &&
      node.elements.length === 2 &&
      node.elements.every((element) => ts.isStringLiteral(element))
    ) {
      const [specifier, target] = node.elements;
      aliases.set(specifier.text, target.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return aliases;
}

function callsWorkspaceSourceAliases(source, path) {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, kind);
  let imported = false;
  let called = false;
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.endsWith('/vitest.workspace-source-aliases.js')
    ) {
      imported = true;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'workspaceSourceAliases'
    ) {
      called = true;
    }
    ts.forEachChild(node, visit);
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
  for (const config of [
    'apps/core/vitest.macos-real.config.ts',
    'apps/core/vitest.performance.config.ts',
  ]) {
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
  const source = Object.keys(files).filter((path) => path.startsWith('apps/core/performance/') || path.startsWith('tests/performance/'))
    .map((path) => files[path]).join('\n');
  const performanceCases = all.map((path) => files[path]).join('\n');
  const declaredCases =
    (performanceCases.match(/\b(?:it|test)\s*\(/g)?.length ?? 0) +
    (performanceCases.match(/\b(?:it|test)\.runIf\s*\(/g)?.length ?? 0);
  let definition = {};
  try {
    definition = JSON.parse(files['package.json'] ?? '{}');
  } catch {
    // Governance reports the malformed package definition separately.
  }
  const sourceRunner = definition.scripts?.['test:performance:p1-global:source'] ?? '';
  const aggregateRunner = definition.scripts?.['test:performance:p1-global'] ?? '';
  const defaultPerformanceRunner = definition.scripts?.['test:performance'] ?? '';
  const sourcePerformance = files['apps/core/performance/p1-global-source.test.ts'] ?? '';
  const fileCommit = files['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] ?? '';
  const officeFormats = files['apps/core/src/modules/source-evidence/source-import-formats.ts'] ?? '';
  const officePool = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] ?? '';
  const officeSandbox = files['apps/core/src/modules/source-evidence/office-worker-sandbox.ts'] ?? '';
  const officeProtocol = files[
    'apps/core/src/modules/source-evidence/worker/office-worker-protocol.ts'
  ] ?? '';
  const officeParsers = files['apps/core/src/modules/source-evidence/worker/office-worker-parsers.ts'] ?? '';
  const officeContract = files['apps/core/src/modules/source-evidence/source-evidence-contract.ts'] ?? '';
  const officeMigration = files['db/global-migrations/0010_native_locator_contract.sql'] ?? '';
  const officeFixture = files['apps/core/test-fixtures/office-worker-fixture.mjs'] ?? '';
  const officePoolTests = files['apps/core/src/modules/source-evidence/office-worker-pool.test.ts'] ?? '';
  const officeParserTests = files[
    'apps/core/src/modules/source-evidence/worker/office-worker-parsers.test.ts'
  ] ?? '';
  const officeImportTests = files['apps/core/src/modules/source-evidence/office-file-import.test.ts'] ?? '';
  const directoryMigration = files['db/global-migrations/0011_directory_binding_contract.sql'] ?? '';
  const scopeMigration = files['db/global-migrations/0008_data_use_scope_v2_contract.sql'] ?? '';
  const representationMigration = files['db/global-migrations/0009_source_representation_contract.sql'] ?? '';
  const importFormats = files['apps/core/src/modules/source-evidence/source-import-formats.ts'] ?? '';
  const globalSchemaTests = files['apps/core/src/adapters/sqlite/global-schema.test.ts'] ?? '';
  const lifecycleOwnerTests = files['apps/core/src/adapters/sqlite/global-data-lifecycle.test.ts'] ?? '';
  const directoryContract = files['apps/core/src/modules/source-evidence/source-directory-contract.ts'] ?? '';
  const directoryEngine = `${files['apps/core/src/modules/source-evidence/source-directory-bindings.ts'] ?? ''}\n${
    files['apps/core/src/modules/source-evidence/source-directory-scan-reconcile.ts'] ?? ''}`;
  const directoryTests = files['apps/core/src/adapters/sqlite/global-source-directory.test.ts'] ?? '';
  const directoryFs = files['apps/core/src/modules/source-evidence/source-directory-scan-fs.ts'] ?? '';
  const directoryRoutes = files['apps/core/src/adapters/loopback-http/directory-bindings-routes.ts'] ?? '';
  const directoryRouteTests = files[
    'apps/core/src/adapters/loopback-http/directory-bindings-routes.test.ts'
  ] ?? '';
  const directoryPanel = files[
    'apps/control-center/src/features/directory-sync/DirectorySyncPanel.tsx'
  ] ?? '';
  const directoryClient = files['apps/control-center/src/api/directory-bindings-client.ts'] ?? '';
  const sourcesPage = files['apps/control-center/src/pages/SourcesPage.tsx'] ?? '';
  const dataUsePanel = files['apps/control-center/src/features/data-use/DataUsePanel.tsx'] ?? '';
  const i18nMessages = `${files['apps/control-center/src/i18n/messages.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/directory-sync.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/conversation-history.ts'] ?? ''}\n${
    files['apps/control-center/src/i18n/exports.ts'] ?? ''}`;
  const directoryE2e = files['tests/e2e/f2-directory-sync.spec.ts'] ?? '';
  const historyMigration = files['db/global-migrations/0012_conversation_history_contract.sql'] ?? '';
  const historyContract = files[
    'apps/core/src/modules/source-evidence/source-conversation-history-contract.ts'
  ] ?? '';
  const historyEngine = files['apps/core/src/modules/source-evidence/source-conversation-history.ts'] ?? '';
  const historyTests = files[
    'apps/core/src/modules/source-evidence/source-conversation-history.test.ts'
  ] ?? '';
  const historyRoutes = files['apps/core/src/adapters/loopback-http/conversation-history-routes.ts'] ?? '';
  const historyRouteTests = files[
    'apps/core/src/adapters/loopback-http/conversation-history-routes.test.ts'
  ] ?? '';
  const historyWireContract = files[
    'apps/core/src/adapters/loopback-http/contracts/conversation-history.ts'
  ] ?? '';
  const historyClient = files['apps/control-center/src/api/conversation-history-client.ts'] ?? '';
  const historySection = files[
    'apps/control-center/src/features/conversation-history/ConversationHistorySection.tsx'
  ] ?? '';
  const historyModel = files[
    'apps/control-center/src/features/conversation-history/conversation-history-model.ts'
  ] ?? '';
  const inspectorView = files['apps/control-center/src/features/sources/SourceInspectorView.tsx'] ?? '';
  const sourcesWireContract = files['apps/core/src/adapters/loopback-http/contracts/sources.ts'] ?? '';
  const connectorCapture = files['apps/core/src/modules/source-evidence/source-connector-capture.ts'] ?? '';
  const historyRepo = files['apps/core/src/adapters/sqlite/source-history-repository.ts'] ?? '';
  const historyE2e = files['tests/e2e/f2-conversation-history.spec.ts'] ?? '';
  const exportMigration = files['db/global-migrations/0013_human_readable_export_contract.sql'] ?? '';
  const exportComposer = `${files['apps/core/src/composition/export-composer.ts'] ?? ''}\n${
    files['apps/core/src/composition/export-render.ts'] ?? ''}\n${
    files['apps/core/src/composition/export-contract.ts'] ?? ''}`;
  const exportTests = files['apps/core/src/composition/export-composer.test.ts'] ?? '';
  const exportRoutes = files['apps/core/src/adapters/loopback-http/export-routes.ts'] ?? '';
  const exportRouteTests = files[
    'apps/core/src/adapters/loopback-http/export-routes.test.ts'
  ] ?? '';
  const exportClient = files['apps/control-center/src/api/exports-client.ts'] ?? '';
  const dataPrivacyPage = files['apps/control-center/src/pages/DataPrivacyPage.tsx'] ?? '';
  const exportE2e = files['tests/e2e/f2-exports.spec.ts'] ?? '';
  const modelRoleMigration = files['db/global-migrations/0014_role_aware_model_profile_contract.sql'] ?? '';
  const modelRoleContract = files['apps/core/src/modules/user-control/user-control-contract.ts'] ?? '';
  const modelAdapter = files['apps/core/src/adapters/cognition-model/openai-compatible-adapter.ts'] ?? '';
  const modelAdapterTests = files[
    'apps/core/src/adapters/cognition-model/openai-compatible-adapter.test.ts'
  ] ?? '';
  const modelProfileService = files['apps/core/src/application/model-profiles.ts'] ?? '';
  const modelProfileTests = files['apps/core/src/application/model-profiles.test.ts'] ?? '';
  const userControlRoutes = files['apps/core/src/adapters/loopback-http/user-control-routes.ts'] ?? '';
  const settingsPage = `${files['apps/control-center/src/features/settings/SettingsPage.tsx'] ?? ''}\n${
    files['apps/control-center/src/features/settings/ModelRolesPanel.tsx'] ?? ''}`;
  const modelCard = files['apps/control-center/src/features/settings/ModelProfileCard.tsx'] ?? '';
  const modelProfileE2e = files['tests/e2e/f1-model-profile.spec.ts'] ?? '';
  const commandWorker = files['tests/e2e/command-worker.mjs'] ?? '';
  const rootComposition = files['apps/core/src/composition/root.ts'] ?? '';
  const serverSource = files['apps/core/src/adapters/loopback-http/server.ts'] ?? '';
  const lifecycleContract = files['apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts'] ?? '';
  const gardenSummary = files['apps/core/src/support/read-models/garden-summary-read-model.ts'] ?? '';
  const sourceFacade = files['apps/core/src/modules/source-evidence/source-evidence.ts'] ?? '';
  // The main-process bundle must never load a parsing library; only the
  // worker entry's parsing module may. Tests and fixtures are not production.
  const parseLibraryOutsideWorker = Object.entries(files)
    .filter(([path, text]) =>
      isProductionPath(path)
      && !path.startsWith('apps/core/src/modules/source-evidence/worker/')
      && /(?:from|import)\s*\(?\s*['"](?:pdfjs-dist|jszip|fast-xml-parser|linkedom)/.test(text))
    .map(([path]) => path);
  const sourceProduction = Object.entries(files)
    .filter(([path]) => isProductionPath(path) && path.includes('/source-evidence/'))
    .map(([, text]) => text)
    .join('\n');
  const contextRunner = definition.scripts?.['test:performance:p1-global:context'] ?? '';
  const contextPerformance = files['apps/core/performance/p1-global-context.test.ts'] ?? '';
  const contextPool = files['apps/core/src/modules/context/context-worker-pool.ts'] ?? '';
  const contextProtocol = files[
    'apps/core/src/modules/context/worker/context-worker-protocol.ts'
  ] ?? '';
  const contextEntry = files['apps/core/src/modules/context/worker/context-worker-entry.ts'] ?? '';
  const contextSelection = files[
    'apps/core/src/modules/context/worker/context-worker-selection.ts'
  ] ?? '';
  const contextPoolTests = files['apps/core/src/modules/context/context-worker-pool.test.ts'] ?? '';
  const contextRepository = files['apps/core/src/adapters/sqlite/context-repository.ts'] ?? '';
  const contextGrantRecheck = contextRepository.match(
    /finalRecheck\([\s\S]{0,1600}?return 'INDEX_STALE'/,
  )?.[0] ?? '';
  const dataLifecycleOwner = files['apps/core/src/modules/data-lifecycle/data-lifecycle.ts'] ?? '';
  const contextOwner = files['apps/core/src/modules/context/context.ts'] ?? '';
  const agentRuntime = files['apps/core/src/modules/agent-runtime/agent-runtime.ts'] ?? '';
  const agentRuntimeContract = files[
    'apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'
  ] ?? '';
  const committedOutcomeBlock = agentRuntimeContract.match(
    /export const CommittedContextDeliveryOutcomeSchema = z\.enum\(\[[\s\S]*?\]\);/,
  )?.[0] ?? '';
  const contextDeliveryTable = (files['db/global-migrations/0003_cognition_context_contract.sql'] ?? '').match(
    /CREATE TABLE ar_context_delivery_results \([\s\S]*?\n\);/,
  )?.[0] ?? '';
  const coreStack = files['apps/core/src/composition/core-stack.ts'] ?? '';
  const contextProduction = Object.entries(files)
    .filter(([path]) => isProductionPath(path) && (
      path.includes('/modules/context/') ||
      path.endsWith('/adapters/sqlite/context-repository.ts') ||
      path.endsWith('/modules/agent-runtime/agent-runtime.ts') ||
      path.endsWith('/composition/core-stack.ts')
    ))
    .map(([, text]) => text)
    .join('\n');
  const projectionRunner = definition.scripts?.['test:performance:p1-global:projection'] ?? '';
  const hiveRunner = definition.scripts?.['test:performance:p1-global:hive'] ?? '';
  const projectionPerformance = files['apps/core/performance/p1-global-projection.test.ts'] ?? '';
  const hivePerformance = files['apps/core/performance/p1-global-hive.test.ts'] ?? '';
  const readModelStore = files['apps/core/src/support/read-models/read-model-store.ts'] ?? '';
  const hiveProjection = files[
    'apps/core/src/support/read-models/cognition-hive-read-model.ts'
  ] ?? '';
  const hiveRoutes = files['apps/core/src/adapters/loopback-http/hive-routes.ts'] ?? '';
  const displayCache = files[
    'apps/control-center/src/display-cache/indexed-display-cache.ts'
  ] ?? '';
  const readModelCache = files[
    'apps/control-center/src/display-cache/read-model-cache.ts'
  ] ?? '';
  const webRunner = definition.scripts?.['test:performance:p1-global:web'] ?? '';
  const webPerformance = files['tests/performance/p1-global-web.spec.ts'] ?? '';
  const webPerformanceConfig = files['playwright.performance.config.ts'] ?? '';
  const performanceRuntime = files[
    'apps/core/performance/read-model-performance-runtime.ts'
  ] ?? '';
  const browserTransport = files['apps/control-center/src/api/transport.ts'] ?? '';
  const globalReadState = files[
    'apps/control-center/src/display-cache/global-read-state.ts'
  ] ?? '';
  const virtualWindow = files['apps/control-center/src/components/VirtualWindow.tsx'] ?? '';
  const commandResume = files[
    'apps/control-center/src/api/cognition-command-resume.ts'
  ] ?? '';
  const commandError = files['apps/control-center/src/api/command-error.ts'] ?? '';
  const workshopClient = files['apps/control-center/src/api/workshop-client.ts'] ?? '';
  const cognitionInspector = files[
    'apps/control-center/src/features/cognition-hive/CognitionInspectorContent.tsx'
  ] ?? '';
  const sourceInspector = files[
    'apps/control-center/src/features/sources/SourceInspectorContent.tsx'
  ] ?? '';
  const cognitionCommandObservation = files[
    'apps/control-center/src/features/durable-operation-observation.ts'
  ] ?? '';
  const workshopRoutes = files['apps/core/src/adapters/loopback-http/workshop-routes.ts'] ?? '';
  const commandRouter = files['apps/core/src/application/application-command-router.ts'] ?? '';
  const appShell = files['apps/control-center/src/app/AppShell.tsx'] ?? '';
  const hiveCanvas = files[
    'apps/control-center/src/features/cognition-hive/HiveCanvas.tsx'
  ] ?? '';
  const gardenReadModel = files[
    'apps/core/src/support/read-models/garden-summary-read-model.ts'
  ] ?? '';
  const globalDiscovery = files[
    'apps/core/src/support/read-models/global-discovery-read-model.ts'
  ] ?? '';
  const readModelMaintenance = files[
    'apps/core/src/support/read-models/read-model-maintenance.ts'
  ] ?? '';
  const gardenMigration = files['db/global-migrations/0006_garden_summary_contract.sql'] ?? '';
  const discoveryRoutes = files[
    'apps/core/src/adapters/loopback-http/discovery-routes.ts'
  ] ?? '';
  const gardenExperience = files[
    'apps/control-center/src/features/garden/GardenExperience.tsx'
  ] ?? '';
  const readModelStatus = files[
    'apps/core/src/support/read-models/read-model-status.ts'
  ] ?? '';
  const cognitionOperationStore = files[
    'apps/core/src/adapters/sqlite/cognition-operation-store.ts'
  ] ?? '';
  const cognitionRepository = files[
    'apps/core/src/adapters/sqlite/cognition-repository.ts'
  ] ?? '';
  const cognitionSourceDeletion = files[
    'apps/core/src/adapters/sqlite/cognition-source-deletion-repository.ts'
  ] ?? '';
  const cognitionOrganization = files[
    'apps/core/src/adapters/sqlite/cognition-organization-store.ts'
  ] ?? '';
  const dataUseGrants = files[
    'apps/core/src/adapters/sqlite/data-use-grant-repository.ts'
  ] ?? '';
  const backupRestore = files[
    'apps/core/src/adapters/sqlite/backup-restore-support.ts'
  ] ?? '';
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
      seedsFinalTables: /INSERT INTO app_(?:source_library_rows|source_metadata_fts|cognition_workshop_rows|workshop_fts|cognition_hive_cells|cognition_hive_edges|cognition_fts|garden_summary)/.test(source),
    },
    sourceContract: {
      runnerCases:
        /SAPILUME_SOURCE_PERFORMANCE_CASE=source\b/.test(sourceRunner) &&
        /SAPILUME_SOURCE_PERFORMANCE_CASE=cascade\b/.test(sourceRunner) &&
        (sourceRunner.match(/performance\/p1-global-source\.test\.ts/g)?.length ?? 0) === 2,
      runnerTitleFilter: /(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(sourceRunner),
      executableCases:
        /it\.runIf\([^\n]*'source'\)/.test(sourcePerformance) &&
        /it\.runIf\([^\n]*'cascade'\)/.test(sourcePerformance) &&
        /executedPerformanceCases\.add\('source'\)/.test(sourcePerformance) &&
        /executedPerformanceCases\.add\('cascade'\)/.test(sourcePerformance) &&
        /afterAll\([\s\S]*executedPerformanceCases/.test(sourcePerformance),
      corpus:
        /10 \* 1024 \* 1024/.test(sourcePerformance) &&
        /300_000/.test(sourcePerformance) &&
        /50_001/.test(sourcePerformance) &&
        /'界'\.repeat\(171\)/.test(sourcePerformance) &&
        /measureConcurrentHttp\([\s\S]{0,300}\b32\b/.test(sourcePerformance),
      mutationProof:
        /DELETE FROM se_exact_quote_index/.test(sourcePerformance) &&
        /DROP INDEX cg_revision_evidence_source_basis/.test(sourcePerformance),
      cascadeConfirmGate:
        /expectLatency\('10k cascade confirm \(production HTTP\)'/.test(sourcePerformance) &&
        /p95:\s*1_300,\s*p99:\s*1_600,\s*max:\s*1_800/.test(sourcePerformance) &&
        /lag:\s*800,\s*response:\s*64 \* 1024/.test(sourcePerformance) &&
        !/reportLatency\('10k cascade confirm/.test(sourcePerformance),
      byteOwner:
        !/\bcanonicalText\b/.test(sourceProduction) &&
        /const canonical = input\.canonicalBytes;/.test(fileCommit) &&
        /this\.repository\.insertEvidenceSpans\(\s*prepared\.spans\.map/.test(fileCommit) &&
        !/prepared\.spans\.(?:map|forEach)\([^\n]*insertEvidenceSpans\(\[/.test(fileCommit),
      exactQuoteOwner:
        !/resolveExactQuoteScan|scanExactQuote|findExactQuoteCandidatesByScan/.test(sourceProduction) &&
        /SMALL_BATCH_RECEIPTS = 128/.test(sourceProduction) &&
        /SMALL_BATCH_PAYLOAD_BYTES = 192 \* 1024/.test(sourceProduction),
      officeWorker: {
        parseLibrariesOnlyInWorker:
          parseLibraryOutsideWorker.length === 0 &&
          /from 'fast-xml-parser'/.test(officeParsers) &&
          /from 'jszip'/.test(officeParsers) &&
          /from 'linkedom'/.test(officeParsers) &&
          /pdfjs-dist\/legacy\/build\/pdf\.mjs/.test(officeParsers),
        workerCapabilitySandbox:
          /officeWorkerLaunch\(this\.entryPath, stagingDir/.test(officePool) &&
          /'--permission'/.test(officeSandbox) &&
          /macosProfile/.test(officeSandbox) &&
          /\/usr\/bin\/sandbox-exec/.test(officeSandbox) &&
          /\(deny network\*\)/.test(officeSandbox) &&
          /--allow-fs-read=/.test(officeSandbox) &&
          /--allow-fs-write=/.test(officeSandbox) &&
          /SAPILUME_OFFICE_STAGING_DIR/.test(officeSandbox) &&
          !/--allow-(?:net|addons|ffi|child-process|worker|wasi)/.test(officeSandbox) &&
          /capability-probe/.test(officeFixture) &&
          /tcp=denied;udp=denied;dns=denied;read=denied;write=denied;symlink=denied/.test(officePoolTests),
        boundedStaging:
          /flag: 'wx'/.test(officePool) &&
          /rm\(paths\.inputPath/.test(officePool) &&
          /OFFICE_CANONICAL_MAX_BYTES/.test(officePool) &&
          /inputSha256/.test(officeProtocol) &&
          !/originalBytes\b/.test(officeProtocol),
        deadlineBreakerAndMemory:
          /OFFICE_WORKER_DEADLINE_MS = 30_000/.test(officeProtocol) &&
          /SIGTERM/.test(officePool) &&
          /SIGKILL/.test(officePool) &&
          /replenishmentBlocked/.test(officePool) &&
          /--max-old-space-size/.test(officeSandbox) &&
          /LANG: 'C'/.test(officeSandbox),
        parserSafetyBudgets:
          /OFFICE_ZIP_MAX_ENTRIES = 10_000/.test(officeProtocol) &&
          /OFFICE_ZIP_MAX_RATIO = 100/.test(officeProtocol) &&
          /256 \* 1024 \* 1024/.test(officeProtocol) &&
          /64 \* 1024 \* 1024/.test(officeProtocol) &&
          /NESTED_ARCHIVE_EXTENSIONS/.test(officeParsers),
        honestRejection:
          /SOURCE_FILE_NO_TEXT_LAYER/.test(officeProtocol) &&
          /EXTERNAL_REFERENCE_SKIPPED/.test(officeProtocol) &&
          /HTML_FOREIGN_CHARSET_IGNORED/.test(officeProtocol) &&
          !/docm|xlsm|pptm/.test(officeFormats) &&
          /'PARSED'/.test(officeContract) &&
          (officeFormats.match(/parserId: '/g)?.length ?? 0) === 7,
        locatorOwner:
          /CREATE TABLE se_span_native_locators/.test(officeMigration) &&
          /REFERENCES se_evidence_spans/.test(officeMigration) &&
          /insertSpanNativeLocators/.test(fileCommit),
        faultProof:
          /stop-self/.test(officeFixture) &&
          /SIGSTOP/.test(officePoolTests) &&
          /SourceFileParseTimeout/.test(officePoolTests) &&
          /tampered/.test(officePoolTests) &&
          /replenish|backoff/.test(officePoolTests) &&
          /OfficeParseNoTextLayer/.test(officeParserTests) &&
          /nested archive/.test(officeParserTests) &&
          /ratio/.test(officeParserTests) &&
          /REPLAYED/.test(officeImportTests) &&
          /removeSourceContent/.test(officeImportTests),
      },
      scopeV2Contract: {
        migration:
          /CREATE TABLE dl_data_use_grants \(/.test(scopeMigration) &&
          /scope_json TEXT NOT NULL/.test(scopeMigration) &&
          /json_object\('mode', 'EXACT', 'value', grant_row\.agent_registration_id\)/.test(scopeMigration) &&
          /json_object\('mode', 'EXACT', 'value', grant_row\.profile_generation\)/.test(scopeMigration) &&
          !/agent_registration_id TEXT/.test(scopeMigration) &&
          /schema_version = 8/.test(scopeMigration),
        contract:
          /DataUseScopeSchema/.test(lifecycleContract) &&
          /dataUseDimensionSchema/.test(lifecycleContract) &&
          /mode: z\.literal\('ANY'\)/.test(lifecycleContract) &&
          /mode: z\.literal\('EXACT'\)/.test(lifecycleContract) &&
          /canonicalDataUseScopeJson/.test(lifecycleContract) &&
          /dataUseGrantCovers/.test(lifecycleContract),
        testProof:
          /scope_json with identical coverage semantics/.test(lifecycleOwnerTests) &&
          /canonicalDataUseScopeJson/.test(lifecycleOwnerTests) &&
          /"mode":"EXACT"/.test(globalSchemaTests) &&
          /"mode":"ANY"/.test(globalSchemaTests),
      },
      representationContract: {
        migration:
          /CREATE TABLE se_source_representations/.test(representationMigration) &&
          /source_revision_id TEXT NOT NULL UNIQUE REFERENCES se_source_revisions/.test(representationMigration) &&
          /parser_id TEXT NOT NULL/.test(representationMigration) &&
          /backfill:/.test(representationMigration) &&
          /schema_version = 9/.test(representationMigration),
        contract:
          /SOURCE_IMPORT_FORMATS/.test(importFormats) &&
          /SourceImportFormat/.test(importFormats) &&
          /insertSourceRepresentation\(\{/.test(fileCommit) &&
          /sourceRepresentation\(sourceRevisionId: string\)/.test(sourceFacade) &&
          /findSourceRepresentation/.test(sourceFacade),
        testProof:
          /backfills one text representation per FILE revision/.test(globalSchemaTests) &&
          /refuses to backfill a representation for a FILE revision without an import receipt/
            .test(globalSchemaTests) &&
          /imports DOCX into representation, paragraph spans, locators and exact quote/
            .test(officeImportTests),
      },
      directoryContract: {
        migration:
          /CREATE TABLE se_directory_bindings/.test(directoryMigration) &&
          /CREATE TABLE se_directory_entries/.test(directoryMigration) &&
          /CREATE TABLE se_directory_scan_operations/.test(directoryMigration) &&
          /'DIRECTORY_SYNC'/.test(directoryMigration) &&
          /'RETIRED'/.test(directoryMigration) &&
          /WHERE state IN \('ACTIVE', 'SUSPENDED'\)/.test(directoryMigration) &&
          /json_set\(grant_row\.scope_json, '\$\.binding'/.test(directoryMigration) &&
          /UNIQUE \(binding_id, scan_generation\)/.test(directoryMigration),
        scopeDimension:
          /'DIRECTORY_SYNC'/.test(lifecycleContract) &&
          /binding: dataUseDimensionSchema/.test(lifecycleContract) &&
          /dimensionCovers\(grantScope\.binding/.test(lifecycleContract) &&
          /'\$\.binding\.mode'\) = 'ANY'/.test(gardenSummary),
        ownerEngine:
          /implements OwnerWorkParticipant/.test(directoryEngine) &&
          /'MAINTENANCE' as const/.test(directoryEngine) &&
          /isSymbolicLink/.test(directoryEngine) &&
          /realpathSync\.native/.test(directoryEngine) &&
          /COMPLETED_WITH_GAPS/.test(directoryEngine) &&
          /'REVOKED'/.test(directoryEngine) &&
          /authorizationGeneration/.test(directoryEngine) &&
          /deleteMissingSource/.test(directoryEngine) &&
          /retireDirectoryBinding/.test(directoryEngine) &&
          /DIRECTORY_SCAN_ERROR_ENTRY_DRIFT/.test(directoryEngine) &&
          /DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT/.test(directoryEngine) &&
          /rawSegments/.test(directoryEngine) &&
          /rawSegments/.test(directoryFs) &&
          /normalize\('NFC'\)/.test(directoryFs) &&
          /seenInodes/.test(directoryFs) &&
          /readonly directorySync: SourceDirectorySync/.test(sourceFacade) &&
          /ownerWorkRegistry\.register\(sourceEvidence\.directorySync\)/.test(coreStack) &&
          /exactDataUseScope\(\{ binding: input\.bindingId \}\)/.test(coreStack),
        outcomes:
          /'UNCHANGED'/.test(directoryContract) &&
          /'NEW_COMMITTED'/.test(directoryContract) &&
          /'CHANGED_COMMITTED'/.test(directoryContract) &&
          /'MOVED_COMMITTED'/.test(directoryContract) &&
          /'MISSING_OBSERVED'/.test(directoryContract) &&
          /'TERMINAL_UNSUPPORTED'/.test(directoryContract) &&
          /'BLOCKING_GAP'/.test(directoryContract),
        testProof:
          /MOVED_COMMITTED/.test(directoryTests) &&
          /PATH_SCOPED/.test(directoryTests) &&
          /MISSING_OBSERVED/.test(directoryTests) &&
          /COMPLETED_WITH_GAPS/.test(directoryTests) &&
          /TERMINAL_UNSUPPORTED/.test(directoryTests) &&
          /REVOKED/.test(directoryTests) &&
          /recoverExpiredClaims/.test(directoryTests) &&
          /DirectoryBindingInvalid/.test(directoryTests) &&
          /DirectorySyncNotAuthorized/.test(directoryTests) &&
          /linkSync/.test(directoryTests) &&
          /symlinkSync/.test(directoryTests) &&
          /retireDirectoryBinding/.test(directoryTests) &&
          /SourceFileParseTimeout/.test(directoryTests) &&
          /DIRECTORY_ROOT_UNAVAILABLE/.test(directoryTests) &&
          /DIRECTORY_ENTRY_CHANGED_MID_SCAN/.test(directoryTests) &&
          /DIRECTORY_PARSER_FINGERPRINT_DRIFT/.test(directoryTests) &&
          /normalize\('NFD'\)/.test(directoryTests),
        part2: (() => {
          // Reviewed exemption (P2-01C audit minor-3): UserControl.getState()
          // creates the single uc_users row on a virgin database by design;
          // that singleton INSERT is not a route write and stays exempt from
          // the GET zero-write family of checks.
          // GET handlers must stay pure reads: every mutating service call in
          // the routes file belongs to a POST handler. The token list covers
          // the directory orchestration commands plus the generic write seams
          // (activity log, grant lifecycle, owner row writes).
          const mutatingCalls = [
            ...directoryRoutes.matchAll(
              /(?:authorizeBindAndScan|requestDirectoryScan|retireDirectoryBinding|previewDirectoryBinding|activityLog\.record|\.grantUse|\.revokeGrant|\.bindDirectory|upsertDirectoryEntry|deleteDirectoryEntry|insertDirectoryBinding|insertDirectoryScanOperation)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = directoryRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post';
          });
          return {
            httpSurface:
              /app\.post\('\/api\/v1\/directory-bindings\/preview'/.test(directoryRoutes) &&
              /app\.post\('\/api\/v1\/directory-bindings'/.test(directoryRoutes) &&
              /app\.get\('\/api\/v1\/directory-bindings'/.test(directoryRoutes) &&
              /app\.get\('\/api\/v1\/directory-bindings\/:bindingId'/.test(directoryRoutes) &&
              /app\.post\('\/api\/v1\/directory-bindings\/:bindingId\/scans'/.test(directoryRoutes) &&
              /app\.post\('\/api\/v1\/directory-bindings\/:bindingId\/retire'/.test(directoryRoutes) &&
              /registerDirectoryBindingRoutes/.test(serverSource) &&
              /directory-bindings-contract/.test(files['apps/core/package.json'] ?? '') &&
              getZeroWrite,
            routeProof:
              /directory-bindings\/preview/.test(directoryRouteTests) &&
              /drainSourceCount/.test(directoryRouteTests) &&
              /DIRECTORY_BINDING_UNKNOWN/.test(directoryRouteTests) &&
              /WEB_SESSION_INVALID/.test(directoryRouteTests),
            webSurface:
              /DirectorySyncPanel/.test(sourcesPage) &&
              /previewDirectoryBinding/.test(directoryClient) &&
              /requestDirectoryScan/.test(directoryClient) &&
              /retireDirectoryBinding/.test(directoryClient) &&
              /dataUseDirectorySyncHint/.test(dataUsePanel) &&
              /directoryOutcomeGap/.test(i18nMessages) &&
              /directoryRetireConfirm/.test(i18nMessages),
            e2eProof:
              /Authorize and bind/.test(directoryE2e) &&
              /Scan now/.test(directoryE2e) &&
              /Confirm retire/.test(directoryE2e) &&
              /CONTENT_REMOVED/.test(directoryE2e),
          };
        })(),
      },
      historyContract: {
        migration:
          /ALTER TABLE se_connector_turns[\s\S]*?HISTORY_BACKFILL/.test(historyMigration) &&
          /ALTER TABLE se_source_revisions[\s\S]*?HISTORY_BACKFILL/.test(historyMigration) &&
          /CREATE TABLE se_conversation_history_streams/.test(historyMigration) &&
          /CREATE TABLE se_conversation_history_ranges/.test(historyMigration) &&
          /CREATE TABLE se_history_import_operations/.test(historyMigration) &&
          /CREATE TABLE se_history_import_previews/.test(historyMigration) &&
          /UNIQUE \(\s*agent_registration_id, connector_installation_id, surface_id, native_session_id\s*\)/.test(historyMigration) &&
          /UNIQUE \(user_id, request_id\)/.test(historyMigration) &&
          /schema_version = 12/.test(historyMigration),
        originTruth:
          /ConversationOriginSchema = z\.enum\(\['LIVE', 'HISTORY_BACKFILL'\]\)/.test(officeContract) &&
          /origin: turn\.origin/.test(connectorCapture) &&
          /origin: 'LIVE'/.test(fileCommit) &&
          /row\.origin === 'LIVE'/.test(
            files['apps/core/src/gateway/local-agent-gateway/connector-inbox-drainer.ts'] ?? '',
          ),
        readerPort:
          /interface ConversationHistoryReader/.test(historyContract) &&
          /describeRanges\(input: \{/.test(historyContract) &&
          /readRangeEvents\(input: \{/.test(historyContract) &&
          /signal: AbortSignal/.test(historyContract) &&
          /deadlineAtMs: number/.test(historyContract) &&
          /maxRanges: number/.test(historyContract) &&
          /maxEvents: number/.test(historyContract) &&
          /maxBytes: number/.test(historyContract) &&
          /Promise<ConversationHistoryRangePage>/.test(historyContract) &&
          /Promise<ConversationHistoryEventPage>/.test(historyContract) &&
          /ConversationHistoryRangePageSchema/.test(historyContract) &&
          /ConversationHistoryEventPageSchema/.test(historyContract) &&
          /HISTORY_IMPORT_MAX_PLANNED_EVENTS/.test(historyContract) &&
          /HISTORY_IMPORT_MAX_BUFFERED_BYTES/.test(historyContract) &&
          /nextCursor/.test(historyContract) &&
          /historyRangeSetDigest/.test(historyContract) &&
          /'ORIGINAL_COMPLETE'/.test(historyContract) &&
          /'ORIGINAL_PARTIAL'/.test(historyContract) &&
          /'COMPRESSED'/.test(historyContract) &&
          /'UNAVAILABLE'/.test(historyContract),
        ownerEngine:
          /implements OwnerWorkParticipant/.test(historyEngine) &&
          /'MAINTENANCE' as const/.test(historyEngine) &&
          /AWAITING_CONFIRMATION/.test(historyEngine) &&
          /historyRangeImportStateFor/.test(historyEngine) &&
          /origin: 'HISTORY_BACKFILL'/.test(historyEngine) &&
          /deletionGenerationObserved: 0/.test(historyEngine) &&
          /authorization_permission_id/.test(historyMigration) &&
          /operation\.authorizationPermissionId/.test(historyEngine) &&
          /existing\.payloadSha256 !== payloadSha256/.test(historyEngine) &&
          /HISTORY_IMPORT_COUNT_DRIFT/.test(historyEngine) &&
          /ConversationHistoryReaderReportInvalid/.test(historyEngine) &&
          /callHistoryReader/.test(historyEngine) &&
          /HISTORY_READER_CALL_TIMEOUT_MS/.test(historyEngine) &&
          /HISTORY_IMPORT_MAX_PLANNED_EVENTS/.test(historyEngine) &&
          /HISTORY_IMPORT_MAX_BUFFERED_BYTES/.test(historyEngine) &&
          /attempt_count = attempt_count \+ 1/.test(historyRepo) &&
          /releaseHistoryImportOperationRanges/.test(historyEngine) &&
          /expireHistoryImportPreviews/.test(historyEngine) &&
          /readonly conversationHistory: SourceConversationHistory/.test(sourceFacade) &&
          /ownerWorkRegistry\.register\(sourceEvidence\.conversationHistory\)/.test(coreStack) &&
          /exactDataUseScope\(\{ operation: operationId, agent: agentRegistrationId \}\)/.test(coreStack) &&
          /readerFor/.test(coreStack),
        testProof:
          /HISTORY_BACKFILL/.test(historyTests) &&
          /NO_CHANGE_IDEMPOTENT/.test(historyTests) &&
          /AWAITING_CONFIRMATION/.test(historyTests) &&
          /SKIPPED_UNAVAILABLE/.test(historyTests) &&
          /HISTORY_IMPORT_GRANT_REVOKED/.test(historyTests) &&
          /DELETED_GENERATION/.test(historyTests) &&
          /'DRIFTED'/.test(historyTests) &&
          /'EXPIRED'/.test(historyTests) &&
          /'CONSUMED'/.test(historyTests) &&
          /interleaved/.test(historyTests) &&
          /SOURCE_EVENT_CONFLICT/.test(historyTests) &&
          /HISTORY_IMPORT_COUNT_DRIFT/.test(historyTests) &&
          /ConversationHistoryReaderReportInvalid/.test(historyTests) &&
          /cancels a reader hung before its first event page/.test(historyTests) &&
          /bounds an infinite event stream by its admitted planned count/.test(historyTests) &&
          /rejects invalid discovery/.test(historyTests) &&
          /rejects invalid event/.test(historyTests) &&
          /cursor-1/.test(historyTests),
        part2: (() => {
          // GET handlers stay pure reads: every mutating owner/activity call
          // in the routes file belongs to a POST handler.
          const mutatingCalls = [
            ...historyRoutes.matchAll(
              /(?:createHistoryImportPreview|confirmHistoryImportPreview|requestHistoryImport|activityLog\.record)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = historyRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post';
          });
          return {
            httpSurface:
              /app\.get\('\/api\/v1\/conversation-history\/streams'/.test(historyRoutes) &&
              /app\.get\('\/api\/v1\/conversation-history\/streams\/:streamId'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/streams\/:streamId\/import-previews'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/import-previews\/:requestId\/confirm'/.test(historyRoutes) &&
              /app\.post\('\/api\/v1\/conversation-history\/streams\/:streamId\/imports'/.test(historyRoutes) &&
              /app\.get\('\/api\/v1\/conversation-history\/import-operations\/:operationId'/.test(historyRoutes) &&
              /registerConversationHistoryRoutes/.test(serverSource) &&
              /conversation-history-contract/.test(files['apps/core/package.json'] ?? '') &&
              /conversation: z\.object/.test(sourcesWireContract) &&
              getZeroWrite,
            routeProof:
              /import-previews/.test(historyRouteTests) &&
              /'DRIFTED'/.test(historyRouteTests) &&
              /'EXPIRED'/.test(historyRouteTests) &&
              /410/.test(historyRouteTests) &&
              /WEB_SESSION_INVALID/.test(historyRouteTests) &&
              /CONVERSATION_HISTORY_STREAM_UNKNOWN/.test(historyRouteTests),
            webSurface:
              /ConversationHistorySection/.test(inspectorView) &&
              /conversationHistoryStreams/.test(historyClient) &&
              /createHistoryImportPreview/.test(historyClient) &&
              /confirmHistoryImportPreview/.test(historyClient) &&
              /requestHistoryImport/.test(historyClient) &&
              /historyFidelityCompressed/.test(historyModel) &&
              /historyFidelityCompressed/.test(i18nMessages) &&
              /historyConfirmContentHidden/.test(i18nMessages),
            e2eProof:
              /seed-history/.test(commandWorker) &&
              /conversationHistoryReaders/.test(commandWorker) &&
              /Confirm compressed import/.test(historyE2e) &&
              /Compressed/.test(historyE2e) &&
              /Unavailable/.test(historyE2e) &&
              /conversationHistoryReaders/.test(rootComposition),
          };
        })(),
      },
      exportContract: {
        migration:
          /CREATE TABLE dl_export_previews/.test(exportMigration) &&
          /UNIQUE \(user_id, request_id\)/.test(exportMigration) &&
          /cut_digest TEXT NOT NULL/.test(exportMigration) &&
          /include_evidence INTEGER NOT NULL CHECK \(include_evidence IN \(0, 1\)\)/.test(exportMigration) &&
          /CHECK \(status IN \('ACTIVE', 'CONFIRMED', 'EXPIRED'\)\)/.test(exportMigration) &&
          /schema_version = 13/.test(exportMigration),
        ownerEngine:
          /createExportPreview/.test(dataLifecycleOwner) &&
          /confirmExportPreview/.test(dataLifecycleOwner) &&
          /maintainExportPreviews/.test(dataLifecycleOwner) &&
          /enumerateExportableRevisions/.test(exportComposer) &&
          /exportEvidenceSpans/.test(exportComposer) &&
          /exportCutDigest/.test(exportComposer) &&
          /renameSync/.test(exportComposer) &&
          /FORBIDDEN_OUTPUT_PATTERNS/.test(exportComposer) &&
          /new HumanReadableExportCoordinator\(\{/.test(coreStack) &&
          /sweepExportStagingDirectories/.test(rootComposition),
        testProof:
          /'DRIFTED'/.test(exportTests) &&
          /'EXPIRED'/.test(exportTests) &&
          /'CONSUMED'/.test(exportTests) &&
          /REQUEST_CONFLICT/.test(exportTests) &&
          /EXPORT_INTEGRITY_VIOLATION/.test(exportTests) &&
          /EXPORT_CANCELLED/.test(exportTests) &&
          /EXPORT_CUT_STALE/.test(exportTests) &&
          /EXPORT_DESTINATION_INVALID/.test(exportTests) &&
          /EXPORT_DISK_SPACE_INSUFFICIENT/.test(exportTests) &&
          /sweepExportStagingDirectories/.test(exportTests),
        part2: (() => {
          // GET handlers stay pure reads: every mutating owner call in the
          // routes file belongs to a POST handler.
          const mutatingCalls = [
            ...exportRoutes.matchAll(
              /(?:\.createPreview|\.start|\.cancel)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = exportRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post';
          });
          return {
            httpSurface:
              /app\.post\('\/api\/v1\/exports\/preview'/.test(exportRoutes) &&
              /app\.post\('\/api\/v1\/exports'/.test(exportRoutes) &&
              /app\.get\('\/api\/v1\/exports\/current'/.test(exportRoutes) &&
              /app\.post\('\/api\/v1\/exports\/current\/cancel'/.test(exportRoutes) &&
              /registerExportRoutes/.test(serverSource) &&
              /exports-contract/.test(files['apps/core/package.json'] ?? '') &&
              getZeroWrite,
            routeProof:
              /EXPORT_PREVIEW_DRIFTED/.test(exportRouteTests) &&
              /EXPORT_PREVIEW_EXPIRED/.test(exportRouteTests) &&
              /EXPORT_PREVIEW_CONSUMED/.test(exportRouteTests) &&
              /410/.test(exportRouteTests) &&
              /WEB_SESSION_INVALID/.test(exportRouteTests) &&
              /EXPORT_NOT_RUNNING/.test(exportRouteTests),
            webSurface:
              /ExportPanel/.test(dataPrivacyPage) &&
              /previewExport/.test(exportClient) &&
              /startExport/.test(exportClient) &&
              /cancelExport/.test(exportClient) &&
              /exportStatus/.test(exportClient) &&
              /exportEvidenceWarning/.test(i18nMessages) &&
              /exportFailedDrifted/.test(i18nMessages),
            e2eProof:
              /seed-export/.test(commandWorker) &&
              /Confirm export/.test(exportE2e) &&
              /never overwrite/.test(exportE2e) &&
              /nothing was published/.test(exportE2e),
          };
        })(),
      },
      modelRoleContract: {
        migration:
          /model_role TEXT NOT NULL CHECK \(model_role IN \('LLM', 'EMBEDDING', 'RERANKER'\)\)/
            .test(modelRoleMigration) &&
          /destination_json TEXT NOT NULL/.test(modelRoleMigration) &&
          /ON uc_cognition_model_profiles \(model_role\) WHERE state = 'active'/.test(modelRoleMigration) &&
          /'redirect', 'deny'/.test(modelRoleMigration) &&
          /json_extract\(scope_json, '\$\.processingLocation\.value'\) = 'LOCAL'/.test(modelRoleMigration) &&
          !/processing_location TEXT/.test(modelRoleMigration) &&
          /schema_version = 14/.test(modelRoleMigration),
        contract:
          /ModelRoleSchema = z\.enum\(\['LLM', 'EMBEDDING', 'RERANKER'\]\)/.test(modelRoleContract) &&
          /ModelDestinationPolicySchema/.test(modelRoleContract) &&
          /freezeModelDestination/.test(modelRoleContract) &&
          /modelDestinationMatches/.test(modelRoleContract) &&
          /scheme: z\.literal\('https'\)/.test(modelRoleContract) &&
          /redirect: z\.literal\('deny'\)/.test(modelRoleContract) &&
          !/classifyModelEndpoint/.test(modelRoleContract) &&
          !/ModelProcessingLocationSchema/.test(modelRoleContract) &&
          /z\.enum\(\['REMOTE'\]\)/.test(lifecycleContract),
        ownerEngine:
          /role: ModelRole/.test(modelProfileService) &&
          /requireSupportedRole/.test(modelProfileService) &&
          /capabilityFingerprint/.test(modelProfileService) &&
          /MODEL_DESTINATION_DRIFT/.test(modelAdapter) &&
          /transport: ModelTransport/.test(modelAdapter) &&
          /redirect: 'manual'/.test(modelAdapter) &&
          /modelTransport/.test(coreStack) &&
          /activateProfile/.test(
            files['apps/core/src/adapters/sqlite/model-profile-repository.ts'] ?? '',
          ) &&
          /model_role = \?/.test(
            files['apps/core/src/adapters/sqlite/model-profile-repository.ts'] ?? '',
          ),
        testProof:
          /MODEL_DESTINATION_DRIFT/.test(modelAdapterTests) &&
          /loopbackHttpsTransport/.test(modelAdapterTests) &&
          /MODEL_ROLE_UNSUPPORTED/.test(modelProfileTests) &&
          /capabilityFingerprint/.test(modelProfileTests) &&
          /zeroes LOCAL semantics/.test(globalSchemaTests),
        part2: (() => {
          // GET handlers stay pure reads: every mutating call in the routes
          // file belongs to a POST/PUT handler.
          const mutatingCalls = [
            ...userControlRoutes.matchAll(
              /(?:\.saveModelProfile|\.smokeModelProfile|\.activateModelProfile|activityLog\.record)\(/g,
            ),
          ];
          const getZeroWrite = mutatingCalls.every((match) => {
            const before = userControlRoutes.slice(0, match.index);
            const lastHandler = /app\.(get|post|put|patch|delete)\(/g;
            let handler = null;
            for (const handlerMatch of before.matchAll(lastHandler)) handler = handlerMatch[1];
            return handler === 'post' || handler === 'put';
          });
          return {
            httpSurface:
              /app\.get\('\/api\/v1\/model-profiles'/.test(userControlRoutes) &&
              /app\.put\('\/api\/v1\/model-profiles\/llm'/.test(userControlRoutes) &&
              /app\.post\('\/api\/v1\/model-profiles\/llm\/smoke'/.test(userControlRoutes) &&
              /app\.post\('\/api\/v1\/model-profiles\/llm\/activate'/.test(userControlRoutes) &&
              /ModelProfilesOverviewResponseSchema/.test(userControlRoutes) &&
              !/localProcessingGranted/.test(userControlRoutes) &&
              getZeroWrite,
            webSurface:
              /ModelRolesPanel/.test(settingsPage) &&
              /ModelRoleUnavailableCard/.test(settingsPage) &&
              /modelProfilesOverview/.test(
                files['apps/control-center/src/api/user-control-client.ts'] ?? '',
              ) &&
              /app\.get\('\/api\/v1\/model-profiles'/.test(userControlRoutes) &&
              /role="EMBEDDING"/.test(settingsPage) &&
              /role="RERANKER"/.test(settingsPage) &&
              /settingsModelRoleUnavailable/.test(i18nMessages) &&
              !/settingsModelLocalGrant/.test(i18nMessages) &&
              !/localProcessingGranted/.test(modelCard) &&
              /destination\.host/.test(modelCard),
            e2eProof:
              /E2E_TLS_IDENTITY/.test(modelProfileE2e) &&
              /node:https/.test(modelProfileE2e) &&
              /MODEL_PROFILE_ENDPOINT_INVALID/.test(modelProfileE2e) &&
              /modelTransport/.test(commandWorker) &&
              /models\.example\.com:443/.test(modelProfileE2e),
          };
        })(),
      },
    },
    contextContract: {
      runner:
        /pnpm --filter @sapilume\/core build/.test(contextRunner) &&
        (contextRunner.match(/performance\/p1-global-context\.test\.ts/g)?.length ?? 0) === 1 &&
        !/(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(contextRunner),
      executableDenominator:
        /const NORMAL_WARMUPS = 3;/.test(contextPerformance) &&
        /const NORMAL_SAMPLES = 30;/.test(contextPerformance) &&
        /const CONCURRENCY = 8;/.test(contextPerformance) &&
        /const CONTEXT_CORPUS_SIZE = 5_000;/.test(contextPerformance) &&
        /toBe\(CONTEXT_CORPUS_SIZE\)/.test(contextPerformance) &&
        /let executed = false;/.test(contextPerformance) &&
        /executed = true;/.test(contextPerformance) &&
        /afterAll\([\s\S]*if \(!executed\)/.test(contextPerformance),
      productionPool:
        /new ContextWorkerPool\(\{ databasePath: deps\.databasePath \}\)/.test(coreStack) &&
        /new ContextWorkerPool\(/.test(contextPerformance) &&
        /dist\/modules\/context\/worker\/context-worker-entry\.js/.test(contextPerformance) &&
        /CONTEXT_WORKER_POOL_DEFAULT_SIZE = 1/.test(contextProtocol) &&
        /CONTEXT_WORKER_POOL_MAX_SIZE = 2/.test(contextProtocol) &&
        /openReadonlyDatabase\(databasePath, 250\)/.test(contextEntry) &&
        /readonly Context candidate selection/.test(files[
          'apps/core/src/modules/context/worker/context-worker-selection.test.ts'
        ] ?? ''),
      referenceOnlyChild:
        /candidateRefs: z\.array\(ContextCandidateRefSchema\)\.max\(100\)/.test(contextProtocol) &&
        !/\b(?:statement|renderedContent|content)\s*:/.test(contextProtocol) &&
        !/\b(?:fetch|https?|keychain)\s*\(/i.test(`${contextEntry}\n${contextSelection}`) &&
        !/\bopenDatabase\s*\(/.test(`${contextEntry}\n${contextSelection}`),
      budgets:
        /expect\(normal\.p95\)\.toBeLessThanOrEqual\(350\)/.test(contextPerformance) &&
        /expect\(normal\.p99\)\.toBeLessThanOrEqual\(1_000\)/.test(contextPerformance) &&
        /expect\(normal\.max\)\.toBeLessThanOrEqual\(1_500\)/.test(contextPerformance) &&
        /expect\(normal\.lagP99Ms\)\.toBeLessThanOrEqual\(30\)/.test(contextPerformance) &&
        /expect\(timeoutMs\)\.toBeLessThanOrEqual\(1_750\)/.test(contextPerformance) &&
        /rssBytes <= 256 \* 1024 \* 1024/.test(contextPerformance) &&
        /maxItems: \(\) => 20/.test(contextPerformance) &&
        /outputBudgetChars: \(\) => 2_200/.test(contextPerformance) &&
        /CONTEXT_WORKER_IPC_MAX_BYTES = 64 \* 1024/.test(contextProtocol),
      faultProof:
        /process\.kill\(worker\.pid, 'SIGSTOP'\)/.test(contextPerformance) &&
        /toEqual\(\['TIMEOUT', 'TIMEOUT'\]\)/.test(contextPerformance) &&
        /const rowsBeforeTimeout = \{/.test(contextPerformance) &&
        /runs:[\s\S]*ar_run_coordination_records/.test(contextPerformance) &&
        /deliveries:[\s\S]*ar_context_delivery_results/.test(contextPerformance) &&
        /toEqual\(rowsBeforeTimeout\)/.test(contextPerformance) &&
        /waitForExit\(stoppedWorkers/.test(contextPerformance) &&
        /old\.pid === worker\.pid/.test(contextPerformance) &&
        /'slow'/.test(contextPoolTests) &&
        /'stale-first'/.test(contextPoolTests) &&
        /'crash'/.test(contextPoolTests) &&
        /ContextSelectionUnavailable/.test(contextPoolTests),
      atomicOwner:
        /repository\.transact\(\(\) => \{[\s\S]*finalRecheck\(\s*prepared\s*,\s*this\.dependencies\.nowMs\(\)\s*,?\s*\)[\s\S]*repository\.persist\(prepared\)[\s\S]*committer\(prepared\)/.test(
          contextOwner,
        ) &&
        !/\b(?:setImmediate|queueMicrotask)\s*\(/.test(contextOwner) &&
        /insertRunWithDeliveryInContextTransaction/.test(agentRuntime) &&
        /use_kind = 'CONTEXT_DELIVERY'/.test(contextRepository) &&
        /owner\.context_watermark !== prepared\.contextWatermark/.test(contextRepository),
      exactGrantRecheck:
        /FROM dl_data_use_grants/.test(contextGrantRecheck) &&
        /use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'/.test(contextGrantRecheck) &&
        /user_id = \?/.test(contextGrantRecheck) &&
        /generation = \?/.test(contextGrantRecheck) &&
        /dataUseGrantCovers\(\s*'CONTEXT_DELIVERY'/.test(contextGrantRecheck) &&
        /prepared\.request\.userId/.test(contextGrantRecheck) &&
        /prepared\.request\.agentRegistrationId/.test(contextGrantRecheck) &&
        /prepared\.request\.contextPermissionGeneration/.test(contextGrantRecheck) &&
        !/agent_registration_id|IS NULL|IS \?|=== null \|\|/.test(contextGrantRecheck) &&
        /dataUseGrantCovers\(/.test(dataLifecycleOwner) &&
        !/grant\.(?:agentRegistrationId|sourceId|operationId|processingLocation|providerId|profileGeneration)/.test(
          dataLifecycleOwner,
        ),
      timeoutZeroWrites:
        /readonly transient: true/.test(agentRuntime) &&
        /private async resolveTimeout\([\s\S]*findRunForTurn\(turnId\)[\s\S]*return winner \?\? \{[\s\S]{0,160}transient: true,[\s\S]{0,80}outcome: 'TIMEOUT'/.test(agentRuntime) &&
        !/'TIMEOUT'/.test(committedOutcomeBlock) &&
        /'PREPARED'[\s\S]*'EMPTY'[\s\S]*'INDEX_STALE'[\s\S]*'UNAVAILABLE'[\s\S]*'REJECTED'/.test(
          committedOutcomeBlock,
        ) &&
        !/'TIMEOUT'/.test(contextDeliveryTable) &&
        /'PREPARED'[\s\S]*'EMPTY'[\s\S]*'INDEX_STALE'[\s\S]*'UNAVAILABLE'[\s\S]*'REJECTED'/.test(
          contextDeliveryTable,
        ),
      noFallback:
        !/\bworker_threads\b|\bsearchContextCandidates\b|\bContextLexicalCandidatePort\b/.test(
          contextProduction,
        ) &&
        /no request ever falls back to the main thread/.test(contextPool),
    },
    p1r07Contract: {
      runners:
        /pnpm --filter @sapilume\/core build/.test(projectionRunner) &&
        /performance\/p1-global-projection\.test\.ts/.test(projectionRunner) &&
        (projectionRunner.match(/performance\/p1-global-projection\.test\.ts/g)?.length ?? 0) === 1 &&
        /pnpm --filter @sapilume\/core build/.test(hiveRunner) &&
        /performance\/p1-global-hive\.test\.ts/.test(hiveRunner) &&
        (hiveRunner.match(/performance\/p1-global-hive\.test\.ts/g)?.length ?? 0) === 1 &&
        !/(?:^|\s)(?:-t|--testNamePattern)(?:\s|=)/.test(`${projectionRunner}\n${hiveRunner}`),
      denominator:
        /sourceProjectionRuns/.test(sourcePerformance) &&
        /waitForSourceDerivation\(core, 'sources', run\)/.test(sourcePerformance) &&
        /waitForSourceDerivation\(jointCore, 'joint', 1\)/.test(sourcePerformance) &&
        /for \(let run = 1; run <= 5; run \+= 1\)/.test(sourcePerformance) &&
        !/300_000|buildCanonicalSourceCorpus/.test(projectionPerformance) &&
        /250_000/.test(projectionPerformance) &&
        /Array\.from\(\{ length: 4 \}/.test(projectionPerformance) &&
        /runClaimLoop\(store, 2_500\)/.test(projectionPerformance) &&
        /expect\(claimMetrics\.map\(\(metric\) => metric\.count\)\)\.toEqual\(\[2_500, 2_500, 2_500, 2_500\]\)/.test(
          projectionPerformance,
        ) &&
        /const SERIAL_CLAIM_SAMPLE_TARGET = 400;/.test(projectionPerformance) &&
        /const SERIAL_CLAIM_BATCH_PER_SPACE = 64;/.test(projectionPerformance) &&
        /expect\(serialSamples\.length\)\.toBe\(SERIAL_CLAIM_SAMPLE_TARGET\)/.test(projectionPerformance) &&
        /expect\(serialClaimedReceipts\)\.toBeGreaterThanOrEqual\(SERIAL_CLAIM_MIN_RECEIPTS\)/.test(
          projectionPerformance,
        ) &&
        /if \(!claimExecuted\)/.test(projectionPerformance) &&
        /200_000/.test(hivePerformance) &&
        /100_001/.test(hivePerformance) &&
        /run <= 5/.test(hivePerformance) &&
        /const INCREMENTAL_SAMPLES = 30;/.test(hivePerformance) &&
        /if \(!executed\)/.test(hivePerformance),
      budgets:
        /300k exact-quote index owner regression ceiling[^;]{0,240}p95: 45_000/.test(sourcePerformance) &&
        /300k Source owner-receipt to Sources CURRENT[^;]{0,500}p95: 45_000/.test(sourcePerformance) &&
        /300k Source exact-index and projection linkage[^;]{0,240}p95: 60_000/.test(sourcePerformance) &&
        /claimResult\.p95\)\.toBeLessThanOrEqual\(5\)/.test(projectionPerformance) &&
        /claimResult\.p99\)\.toBeLessThanOrEqual\(10\)/.test(projectionPerformance) &&
        /cold\.p95\)\.toBeLessThanOrEqual\(5_000\)/.test(hivePerformance) &&
        /incremental\.p95\)\.toBeLessThanOrEqual\(100\)/.test(hivePerformance) &&
        /response: 2 \* 1024 \* 1024/.test(hivePerformance),
      mutationProof:
        /DROP INDEX app_projection_work_space_due/.test(projectionPerformance) &&
        /canonicalSourceOwnerDigest/.test(sourcePerformance) &&
        /DROP INDEX app_cognition_hive_edges_from/.test(hivePerformance) &&
        /canonicalHiveOwnerDigest\(database\)[\s\S]{0,240}expectedIncrementalOwnerDigest/.test(
          hivePerformance,
        ),
      production:
        /export const READ_MODEL_CLAIM_DUE_SQL = `[\s\S]*UPDATE app_projection_work_receipts/.test(
          readModelStore,
        ) &&
        /INDEXED BY app_projection_work_space_due/.test(readModelStore) &&
        !/\bdl_[a-z0-9_]+\b/.test(readModelStore) &&
        /forward AS \([\s\S]*ORDER BY edge\.relation_id[\s\S]*reverse AS \([\s\S]*ORDER BY edge\.relation_id/.test(
          hiveProjection,
        ) &&
        /HiveTileResponseSchema\.parse/.test(hiveRoutes) &&
        /permissionGeneration/.test(displayCache) &&
        /deletionGeneration/.test(displayCache) &&
        /sessionCacheRevision/.test(readModelCache) &&
        /response\.readModel\.readiness !== 'CURRENT'/.test(readModelCache),
    },
    p1r08Contract: {
      runner:
        webRunner === 'pnpm build && playwright test --config playwright.performance.config.ts' &&
        /testDir: '\.\/tests\/performance'/.test(webPerformanceConfig) &&
        /workers: 1/.test(webPerformanceConfig),
      denominator:
        /const CORPUS_SIZE = 1_000;/.test(webPerformance) &&
        /const WARMUPS = 3;/.test(webPerformance) &&
        /const SAMPLES = 30;/.test(webPerformance) &&
        /kind: 'sources'/.test(webPerformance) &&
        /kind: 'workshop'/.test(webPerformance) &&
        /kind: 'hive'/.test(webPerformance) &&
        /sampleHivePan/.test(webPerformance) &&
        /virtual lists navigate all 1000 items/.test(webPerformance),
      budgets:
        /sources'[^\n]*p95: 1_500[^\n]*p99: 2_200[^\n]*max: 3_000/.test(webPerformance) &&
        /workshop'[^\n]*p95: 1_500[^\n]*p99: 2_200[^\n]*max: 3_000/.test(webPerformance) &&
        /hive'[^\n]*p95: 2_000[^\n]*p99: 3_000[^\n]*max: 4_000/.test(webPerformance) &&
        /p95: 1_200,[\s\S]{0,80}p99: 1_800,[\s\S]{0,80}max: 2_500/.test(webPerformance) &&
        /p95: 250,[\s\S]{0,80}p99: 500,[\s\S]{0,80}max: 750/.test(webPerformance) &&
        /toBeLessThanOrEqual\(100\)/.test(webPerformance) &&
        /toBeLessThanOrEqual\(2_500\)/.test(webPerformance),
      realPath:
        /buildCanonicalWebCorpus/.test(webPerformance) &&
        /copyFileSync\(baseDatabase/.test(webPerformance) &&
        /startIsolatedCore/.test(webPerformance) &&
        /waitForDisplayCache/.test(webPerformance) &&
        /new AxeBuilder/.test(webPerformance) &&
        /data-hive-requested-tile/.test(webPerformance) &&
        /data-hive-rendered-tile/.test(webPerformance) &&
        /httpRequest/.test(performanceRuntime) &&
        /hostname: '127\.0\.0\.1'/.test(performanceRuntime) &&
        /host: canonicalHost/.test(performanceRuntime) &&
        /catch \(error\) \{[\s\S]{0,120}terminateFailedStartup\(child\)/.test(performanceRuntime) &&
        !/fetch\(`\$\{origin\}/.test(performanceRuntime),
      production:
        /commandTails = new Map<string, Promise<void>>/.test(browserTransport) &&
        !/\boperationTail\b/.test(browserTransport) &&
        /outcomeMayBeCommitted \? 60_000 : 15_000/.test(browserTransport) &&
        /kind: 'loading'/.test(globalReadState) &&
        /kind: 'ready-data'/.test(globalReadState) &&
        /kind: 'ready-empty'/.test(globalReadState) &&
        /kind: 'updating'/.test(globalReadState) &&
        /kind: 'degraded'/.test(globalReadState) &&
        /kind: 'failed'/.test(globalReadState) &&
        /totalCount/.test(virtualWindow) &&
        /loadToIndex/.test(virtualWindow) &&
        /aria-setsize=\{totalCount\}/.test(virtualWindow) &&
        /sapilume\.cognition-command-resume\.v1/.test(commandResume) &&
        /cognitionCommandReceipt/.test(cognitionInspector) &&
        /observeDurableOperation/.test(cognitionInspector) &&
        /DURABLE_OPERATION_AUTOMATIC_OBSERVATION_MS = 60_000/.test(cognitionCommandObservation) &&
        /reason: 'PAGE_HIDDEN'/.test(cognitionCommandObservation) &&
        /reason: 'AUTOMATIC_WINDOW_EXHAUSTED'/.test(cognitionCommandObservation) &&
        /document\.visibilityState !== 'hidden'/.test(cognitionCommandObservation) &&
        /rejectWhen/.test(cognitionCommandObservation) &&
        /commandWasDefinitelyRejected/.test(cognitionInspector) &&
        /cognitionObservationRecheck/.test(cognitionInspector) &&
        /observeDurableOperation/.test(sourceInspector) &&
        /sourceDeleteStatus/.test(sourceInspector) &&
        /document\.visibilityState !== 'hidden'/.test(sourceInspector) &&
        /setObservationCycle/.test(sourceInspector) &&
        !/setInterval/.test(sourceInspector) &&
        /RETRYABLE_COMMAND_STATUS/.test(commandError) &&
        /cognitionCommandReceipt/.test(workshopClient) &&
        /cognition-command-receipts\/:idempotencyKey/.test(workshopRoutes) &&
        /browserCommandReceipt/.test(commandRouter) &&
        !/cognitionCommandStatus/.test(workshopClient) &&
        !/cognition-commands\/:operationId/.test(workshopRoutes) &&
        !/browserCommandStatus/.test(commandRouter) &&
        !/edge\.path\s*\?\?/.test(hiveCanvas) &&
        /writeInspectorDescriptor/.test(appShell) &&
        /discoveryClient\.search/.test(appShell),
    },
    p1r09Contract: {
      aggregateRunner:
        defaultPerformanceRunner === 'pnpm test:performance:p1-global' &&
        aggregateRunner === [
          'pnpm test:performance:p1-global:backup-large',
          'pnpm test:performance:p1-global:source',
          'pnpm test:performance:p1-global:context',
          'pnpm test:performance:p1-global:projection',
          'pnpm test:performance:p1-global:hive',
          'pnpm test:performance:p1-global:web',
        ].join(' && '),
      gardenPath:
        /kind: 'garden'/.test(webPerformance) &&
        /api\/v1\/garden-summary/.test(webPerformance) &&
        /FROM app_garden_summary AS garden[\s\S]*JOIN app_projection_watermarks AS sources ON sources\.projection_kind = 'SOURCES'[\s\S]*WHERE garden\.summary_id = 1/.test(gardenReadModel) &&
        /return this\.garden\.read\(\)/.test(globalDiscovery) &&
        /receipt\.space === 'garden'/.test(readModelMaintenance) &&
        /CREATE TABLE app_garden_summary/.test(gardenMigration) &&
        /projection_kind IN \('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN'\)/.test(gardenMigration),
      gardenInterfaceState:
        /readModelStatus\.status\('garden'\)/.test(discoveryRoutes) &&
        /globalReadState/.test(gardenExperience) &&
        /data-read-state=\{readState\.kind\}/.test(gardenExperience) &&
        /displayCacheGeneration:[\s\S]{0,120}own\.displayCacheGeneration \+ sources\.displayCacheGeneration/.test(readModelStatus),
      gardenOwnerFacts:
        /protected recordWorkshopChange[\s\S]{0,800}space: 'workshop'[\s\S]{0,500}space: 'garden'/.test(cognitionOperationStore) &&
        /private recordHiveChange[\s\S]{0,900}space: 'hive'[\s\S]{0,600}space: 'garden'/.test(cognitionRepository) &&
        /UPDATE cg_proposals[\s\S]{0,300}RETURNING operation_id[\s\S]{0,300}recordWorkshopChange\(changed\.operation_id, changedAtMs\)/.test(cognitionRepository) &&
        /ownerKind: 'COGNITION_OPERATION'[\s\S]{0,350}space: 'garden'[\s\S]{0,120}ownerKind: 'COGNITION_OPERATION'/.test(cognitionSourceDeletion) &&
        /space: 'garden'/.test(cognitionOrganization) &&
        /useKind === 'CONTEXT_DELIVERY'[\s\S]{0,300}space: 'garden'/.test(dataUseGrants) &&
        /else if \(space === 'garden'\)[\s\S]{0,400}garden\.applyOperations[\s\S]{0,300}garden\.applyCognitions/.test(readModelMaintenance) &&
        /private readonly garden: GardenSummaryReadModel/.test(globalDiscovery) &&
        !/new GardenSummaryReadModel/.test(globalDiscovery),
      gardenRebuild:
        /VALUES \(1, 0, 0, 0, 0, 0\)/.test(gardenMigration) &&
        /p1r09-garden-operation:/.test(gardenMigration) &&
        /p1r09-garden-cognition:/.test(gardenMigration) &&
        /p1r09-garden-effective:/.test(gardenMigration) &&
        /p1r09-garden-expiry:/.test(gardenMigration) &&
        !/INSERT INTO app_garden_(?:operation|cognition)_contributions[^;]*\bFROM\s+cg_/s.test(gardenMigration) &&
        /DELETE FROM app_garden_operation_contributions/.test(backupRestore) &&
        /DELETE FROM app_garden_cognition_contributions/.test(backupRestore) &&
        /UPDATE app_garden_summary[\s\S]{0,250}forming_operations=0[\s\S]{0,250}active_cognitions=0/.test(backupRestore) &&
        /restore-garden-operation:/.test(backupRestore) &&
        /restore-garden-cognition:/.test(backupRestore) &&
        /restore-garden-effective:/.test(backupRestore) &&
        /restore-garden-expiry:/.test(backupRestore) &&
        /garden_source_count=CASE WHEN projection_kind='SOURCES'[\s\S]{0,180}lifecycle_state='ACTIVE'/.test(backupRestore) &&
        /w\.status='pending'/.test(backupRestore) &&
        /private promoteScheduled[\s\S]*UPDATE app_display_cache_epochs SET epoch = epoch \+ 1/.test(readModelStore),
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
  if (global && entries.some((entry) => entry.version >= 2)) {
    const source = analysis.performance.sourceContract;
    if (!source.runnerCases || source.runnerTitleFilter || !source.executableCases) {
      failures.push('performance: P1R-05 Source runner can skip or select zero cases');
    }
    if (!source.corpus) failures.push('performance: P1R-05 Source corpus denominator changed');
    if (!source.mutationProof) failures.push('performance: P1R-05 Source mutation proof is incomplete');
    if (!source.cascadeConfirmGate) failures.push('performance: 10k cascade confirm gate is missing or widened');
    if (!source.byteOwner) failures.push('source: P1R-05 byte owner or batched import path regressed');
    if (!source.exactQuoteOwner) failures.push('source: P1R-05 exact-quote scan path returned');
  }
  if (global && entries.some((entry) => entry.version >= 8)) {
    const scope = analysis.performance.sourceContract.scopeV2Contract;
    if (!scope.migration) failures.push('scope: 0008 tagged scope_json rebuild or null-wildcard backfill regressed');
    if (!scope.contract) failures.push('scope: DataUseScope tagged-dimension contract regressed');
    if (!scope.testProof) failures.push('scope: scope_json coverage-semantics proof is incomplete');
  }
  if (global && entries.some((entry) => entry.version >= 9)) {
    const representation = analysis.performance.sourceContract.representationContract;
    if (!representation.migration) failures.push('representation: 0009 representation contract regressed');
    if (!representation.contract) {
      failures.push('representation: parser registry or same-transaction representation write regressed');
    }
    if (!representation.testProof) failures.push('representation: representation proof is incomplete');
  }
  if (global && entries.some((entry) => entry.version >= 10)) {
    const office = analysis.performance.sourceContract.officeWorker;
    if (!office.parseLibrariesOnlyInWorker) {
      failures.push('office: a parsing library is imported outside the office worker');
    }
    if (!office.workerCapabilitySandbox) {
      failures.push('office: capability sandbox composition or dynamic adverse proof regressed');
    }
    if (!office.boundedStaging) failures.push('office: staged temp-file or IPC byte contract regressed');
    if (!office.deadlineBreakerAndMemory) {
      failures.push('office: deadline, crash breaker, memory cap or minimal env regressed');
    }
    if (!office.parserSafetyBudgets) failures.push('office: parser safety budgets changed');
    if (!office.honestRejection) failures.push('office: honest rejection or format truth table regressed');
    if (!office.locatorOwner) failures.push('office: native locator contract or same-transaction write regressed');
    if (!office.faultProof) failures.push('office: worker fault or adversarial parser proof is incomplete');
  }
  if (global && entries.some((entry) => entry.version >= 11)) {
    const directory = analysis.performance.sourceContract.directoryContract;
    if (!directory.migration) failures.push('directory: 0011 binding/entry/scan contract or scope backfill regressed');
    if (!directory.scopeDimension) {
      failures.push('directory: seventh scope dimension or DIRECTORY_SYNC kind regressed');
    }
    if (!directory.ownerEngine) failures.push('directory: owner engine, facade delegation or wiring regressed');
    if (!directory.outcomes) failures.push('directory: seven-value reconciliation outcome truth changed');
    if (!directory.testProof) failures.push('directory: reconcile classification or recovery proof is incomplete');
    if (!directory.part2.httpSurface || !directory.part2.routeProof) {
      failures.push('directory: Part 2 HTTP surface, GET zero-write or route proof regressed');
    }
    if (!directory.part2.webSurface || !directory.part2.e2eProof) {
      failures.push('directory: Part 2 Web surface or e2e proof regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 12)) {
    const history = analysis.performance.sourceContract.historyContract;
    if (!history.migration) failures.push('history: 0012 origin columns or history contract tables regressed');
    if (!history.originTruth) failures.push('history: origin threading or backfill hook fence regressed');
    if (!history.readerPort) failures.push('history: reader port or fidelity truth regressed');
    if (!history.ownerEngine) failures.push('history: owner engine, gate, wiring or facade delegation regressed');
    if (!history.testProof) failures.push('history: owner-level proof is incomplete');
    if (!history.part2.httpSurface || !history.part2.routeProof) {
      failures.push('history: Part 2 HTTP surface, GET zero-write or route proof regressed');
    }
    if (!history.part2.webSurface || !history.part2.e2eProof) {
      failures.push('history: Part 2 Web surface or e2e proof regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 13)) {
    const humanExport = analysis.performance.sourceContract.exportContract;
    if (!humanExport.migration) failures.push('export: 0013 export preview contract regressed');
    if (!humanExport.ownerEngine) {
      failures.push('export: owner engine, composer wiring or startup sweep regressed');
    }
    if (!humanExport.testProof) failures.push('export: owner-level proof is incomplete');
    if (!humanExport.part2.httpSurface || !humanExport.part2.routeProof) {
      failures.push('export: Part 2 HTTP surface, GET zero-write or route proof regressed');
    }
    if (!humanExport.part2.webSurface || !humanExport.part2.e2eProof) {
      failures.push('export: Part 2 Web surface or e2e proof regressed');
    }
  }
  if (global && entries.some((entry) => entry.version >= 14)) {
    const modelRole = analysis.performance.sourceContract.modelRoleContract;
    if (!modelRole.migration) failures.push('model: 0014 role/destination contract or LOCAL zeroing regressed');
    if (!modelRole.contract) failures.push('model: role algebra or frozen destination policy regressed');
    if (!modelRole.ownerEngine) failures.push('model: owner engine, adapter fence or transport seam regressed');
    if (!modelRole.testProof) failures.push('model: owner-level proof is incomplete');
    if (!modelRole.part2.httpSurface) {
      failures.push('model: Part 2 HTTP surface or GET zero-write regressed');
    }
    if (!modelRole.part2.webSurface || !modelRole.part2.e2eProof) {
      failures.push('model: Part 2 Web surface or e2e proof regressed');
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
    if (!context.timeoutZeroWrites) failures.push('context: P1R-06 TIMEOUT persistence path returned');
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
    if (analysis.performance.coreFiles !== 2 || analysis.performance.browserFiles !== 1 ||
      analysis.performance.declaredCases !== 3 || analysis.performance.contextBatches !== 10 ||
      analysis.performance.runtimeCases !== 12) failures.push('performance: baseline runner denominator changed');
    if (Object.values(analysis.performance.corpus).some((present) => !present)) failures.push('performance: fixed corpus denominator missing');
  }
  return failures;
}
