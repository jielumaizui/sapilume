import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeRepository, failures, fixture, p1r05Fixture, validateAnalysis, validateGovernance } from './p1-global-invariants-test-support.mjs';

const RETIRED_RESET_PATH = 'apps/core/src/composition/installation-reset.ts';

function retiredResetClassifierSource(extra = '') {
  return [
    "export type SourceFamily = 'retired-project-family' | 'sapilume-global-v1';",
    "if (!objects.has('uc_projects') || objects.has('sl_schema_metadata') || objects.has('sl_schema_migrations')) throw new Error('mixed');",
    "const source = { sourceFamily: 'retired-project-family', nextState: 'READY_FOR_FRESH_INSTALL' as const };",
    "const retired = plan.sourceFamily === 'retired-project-family';",
    'const current = retired ? legacyServiceDescriptor(owners.layout) : stableCoreServiceDescriptor(owners.layout);',
    'const descriptor = retired ? { ...current, programArguments: [plan.service.programExecutable, ...current.programArguments.slice(1)] } : current;',
    "const effects = plan.sourceFamily === 'retired-project-family' ? owners.legacyExternalEffects : owners.managedExternalEffects;",
    'const context = { installationId: plan.installationId };',
    'function canRecordRemovalSettlement(plan: InstallationResetPlan, index: number): boolean {',
    '  return (',
    "    process.platform === 'darwin' &&",
    "    plan.sourceFamily === 'sapilume-global-v1' &&",
    "    plan.externalEffects[plan.externalEffects.length - 1 - index]?.kind === 'codex-marketplace'",
    '  );',
    '}',
    'const recordSettlement = canRecordRemovalSettlement(plan, index);',
    "if (plan.sourceFamily === 'retired-project-family') await effects.removeRetired([effect], context);",
    "else if (recordSettlement) await effects.remove([effect], context, () => progress.write({ pending: { kind: 'EFFECT_SETTLED', index } }));",
    'else await effects.remove([effect], context);',
    "progress.write({ forwardOnly: true, pending: { kind: 'EFFECT', index } });",
    'await finishResetNativeCleanup(plan, owners, published, progress ?? createResetProgress(plan, published), recovery);',
    'await finishResetNativeCleanup(planned, input, published, progress);',
    extra,
  ].join('\n');
}

test('accepts a continuous Project baseline without inventing global completion', () => {
  const analysis = analyzeRepository(fixture());
  assert.equal(analysis.migrations.mode, 'BASELINE');
  assert.deepEqual(validateAnalysis(analysis), []);
  assert.equal(analysis.performance.mode, 'BASELINE');
});

test('governance rejects retired GCS entry, a replaced gate, or stale active docs', () => {
  const retired = fixture();
  const definition = JSON.parse(retired['package.json']);
  definition.scripts['check:gcs-cutover'] = 'echo pass';
  retired['package.json'] = JSON.stringify(definition);
  assert.match(validateGovernance(retired).join('\n'), /retired check:gcs-cutover/);

  const historical = fixture();
  const oldStanding = JSON.parse(historical['package.json']);
  oldStanding.scripts['check:f1-standing'] = 'node scripts/check-f1-standing.mjs';
  historical['package.json'] = JSON.stringify(oldStanding);
  assert.match(validateGovernance(historical).join('\n'), /historical check:f1-standing/);

  const aliased = fixture();
  const alias = JSON.parse(aliased['package.json']);
  alias.scripts.verify = 'node scripts/check-global-cognition-cutover.mjs';
  aliased['package.json'] = JSON.stringify(alias);
  assert.match(validateGovernance(aliased).join('\n'), /still invokes a historical verifier/);

  const replaced = fixture();
  const replacement = JSON.parse(replaced['package.json']);
  replacement.scripts['check:p1-global-invariants'] = 'echo pass';
  replaced['package.json'] = JSON.stringify(replacement);
  assert.match(validateGovernance(replaced).join('\n'), /missing or changed/);

  const falseProof = fixture();
  falseProof['scripts/p1-global-invariants-lib.mjs'] = 'const testProof = /ERROR_CODE/.test(testFile);';
  assert.match(validateGovernance(falseProof).join('\n'), /must not label source tokens as behavior proof/);

  const stale = fixture();
  stale['README.md'] = 'GCS_01_NOT_STARTED';
  assert.match(validateGovernance(stale).join('\n'), /README/);
});

test('rejects a migration gap or mixed schema family', () => {
  const gap = fixture();
  delete gap['db/migrations/0020_fixture.sql'];
  assert.match(failures(gap).join('\n'), /ledger is not continuous/);

  const mixed = fixture();
  mixed['db/global-migrations/0001_global.sql'] = 'SELECT 1;\n';
  assert.match(failures(mixed).join('\n'), /families are mixed/);
});

test('rejects new Project authority while allowing the frozen baseline to shrink', () => {
  const files = fixture();
  files['apps/core/src/a.ts'] += 'export const project = "project";\n'.repeat(31);
  assert.match(failures(files).join('\n'), /Project|project/);
});

test('distinguishes retired Project authority from projection implementation terms', () => {
  const files = fixture();
  files['apps/core/src/a.ts'] += [
    'export const projection = "projection";',
    'export const projections = "projections";',
    'export const projecting = "projecting";',
    'export const projected = "projected";',
    'export const ProjectableMarker = class {};',
    'export const ProjectionReceipt = class {};',
  ].join('\n');
  assert.deepEqual(failures(files), []);

  const detector = fixture();
  detector['apps/core/src/a.ts'] += '\nexport const retiredColumnPattern = /(^|_)projects?($|_)/i;\n';
  assert.deepEqual(failures(detector), []);

  for (const authority of ['Project', 'projects', 'project_id', 'projectId', 'ProjectDecision', 'PROJECT_ID']) {
    const mutated = fixture();
    mutated['apps/core/src/a.ts'] += `\nexport const authority = '${authority}';\n`;
    const analysis = analyzeRepository(mutated);
    assert.equal(analysis.projects.occurrenceCount, 1, authority);
  }

  const nativePath = fixture();
  nativePath['apps/core/src/a.ts'] += "\nimport { join } from 'node:path';\nexport const transcriptRoot = join(root, 'projects');\n";
  assert.equal(analyzeRepository(nativePath).projects.occurrenceCount, 0);

  const tavilyPath = 'apps/core/src/adapters/external-search/tavily-search-adapter.ts';
  const tavilyPlan = "const INCLUDED_PLANS = new Set(['researcher', 'project']);\n";
  const providerPlan = fixture();
  providerPlan[tavilyPath] = tavilyPlan;
  assert.equal(analyzeRepository(providerPlan).projects.occurrenceCount, 0);

  providerPlan[tavilyPath] += "const authority = 'project';\n";
  assert.equal(analyzeRepository(providerPlan).projects.occurrenceCount, 1);

  const wrongOwner = fixture();
  wrongOwner['apps/core/src/a.ts'] += tavilyPlan;
  assert.equal(analyzeRepository(wrongOwner).projects.occurrenceCount, 1);

  const legacyProjection = fixture();
  legacyProjection['apps/core/src/a.ts'] += '\nexport const message = "legacy projection verified";\n';
  assert.deepEqual(analyzeRepository(legacyProjection).liveLegacy, []);
});

test('allows only the exact destructive retired-family reset classifier in global production', () => {
  const valid = p1r05Fixture();
  valid[RETIRED_RESET_PATH] = retiredResetClassifierSource();
  assert.deepEqual(failures(valid), []);

  const copied = p1r05Fixture();
  copied['apps/core/src/composition/retired-runtime.ts'] = retiredResetClassifierSource();
  assert.match(failures(copied).join('\n'), /Project|legacy/);

  const expanded = p1r05Fixture();
  expanded[RETIRED_RESET_PATH] = retiredResetClassifierSource("export const ProjectRuntime = 'enabled';");
  assert.match(failures(expanded).join('\n'), /Project|destructive classifier/);

  const nonFresh = p1r05Fixture();
  nonFresh[RETIRED_RESET_PATH] = retiredResetClassifierSource().replace(
    "nextState: 'READY_FOR_FRESH_INSTALL' as const",
    "nextState: 'PROJECT_RUNTIME' as const",
  );
  assert.match(failures(nonFresh).join('\n'), /Project|destructive classifier/);

  const currentRuntime = p1r05Fixture();
  currentRuntime[RETIRED_RESET_PATH] = retiredResetClassifierSource().replace(
    '[plan.service.programExecutable, ...current.programArguments.slice(1)]',
    'current.programArguments',
  );
  assert.match(failures(currentRuntime).join('\n'), /Project|destructive classifier/);

  const currentCleanup = p1r05Fixture();
  currentCleanup[RETIRED_RESET_PATH] = retiredResetClassifierSource().replace('effects.removeRetired([effect], context)', 'effects.remove([effect], context)');
  assert.match(failures(currentCleanup).join('\n'), /Project|destructive classifier/);
  for (const call of [
    'await finishResetNativeCleanup(plan, owners, published, progress ?? createResetProgress(plan, published), recovery);',
    'await finishResetNativeCleanup(planned, input, published, progress);',
  ]) {
    const skipped = p1r05Fixture();
    skipped[RETIRED_RESET_PATH] = retiredResetClassifierSource().replace(call, '');
    assert.match(failures(skipped).join('\n'), /destructive classifier/);
  }
});

test('parses static, type-only, export and dynamic imports and rejects a new SCC', () => {
  const files = fixture();
  files['apps/core/src/b.ts'] = "export type { A } from './a.js';\nexport const b = import('./a.js');\n";
  assert.match(failures(files).join('\n'), /SCC/);

  const selfLoop = fixture();
  selfLoop['apps/core/src/a.ts'] = "import('./a.js');\nexport const a = 1;\n";
  assert.match(failures(selfLoop).join('\n'), /SCC/);
});

test('rejects a new request-side read repair call', () => {
  const files = fixture();
  files['apps/core/src/a.ts'] += 'export function read() { return synchronizeForRead(1); }\n';
  assert.match(failures(files).join('\n'), /read repair/);
});

test('rejects retired Project and pre-global compatibility paths', () => {
  for (const source of [
    "export const state = 'LEGACY_PROJECT';\n",
    'export function clearLegacyBootstrapCredential() {}\n',
    'export const legacyInstallationAccount = "old";\n',
    'export function migrateBindingCredentialOwnership() {}\n',
    'export function legacyMarkerId() {}\n',
    'export function ensureBootstrapCredential() {}\n',
  ]) {
    const files = fixture();
    files['apps/core/src/a.ts'] += source;
    assert.match(failures(files).join('\n'), /legacy/);
  }
});

test('rejects new Cognition orchestration inheritance', () => {
  const files = fixture();
  files['apps/core/src/modules/cognition/new.ts'] = 'export class CognitionNew extends CognitionOld {}\n';
  assert.match(failures(files).join('\n'), /inheritance/);
});

test('rejects a new file above 800 lines or growth beyond a frozen ceiling', () => {
  const files = fixture();
  files['apps/core/src/huge.ts'] = Array.from({ length: 801 }, () => 'export const line = 1;').join('\n');
  assert.match(failures(files).join('\n'), /size/);
});

test('detects focused-test runtime dependency on workspace dist', () => {
  const files = fixture();
  files['vitest.workspace-source-aliases.ts'] = files['vitest.workspace-source-aliases.ts'].replace("'@sapilume/core/contract'", "'@sapilume/core/missing'");
  assert.match(failures(files).join('\n'), /focused-test/);

  const typeOnly = fixture();
  typeOnly['apps/control-center/src/new.test.ts'] = "import type { value } from '@sapilume/core/contract';\n";
  assert.deepEqual(failures(typeOnly), []);
});

test('separates built performance runtime from focused source aliases', () => {
  const files = fixture();
  const analysis = analyzeRepository(files);
  assert.deepEqual(analysis.focusedRuntimeDependencies, []);
  assert.equal(analysis.performanceRuntimeConfig, true);
  assert.deepEqual(validateAnalysis(analysis), []);
  const path = 'apps/core/vitest.performance.config.ts';
  files[path] = files[path].replace('export default', '// formatting and comments carry no authority\nexport default');
  assert.deepEqual(failures(files), []);
  for (const config of ['apps/core/vitest.config.ts', 'apps/core/vitest.macos-real.config.ts']) {
    const invalid = fixture();
    invalid[config] = "export default { test: { environment: 'node' } };";
    assert.match(failures(invalid).join('\n'), /focused-test/);
  }
});

test('rejects missing or widened performance configuration', () => {
  const path = 'apps/core/vitest.performance.config.ts';
  const missing = fixture();
  delete missing[path];
  assert.match(failures(missing).join('\n'), /built\/native runtime contract/);
  for (const include of ["['src/**/*.test.ts']", "['**/*.test.ts']", "['performance/**/*.test.ts', 'src/**/*.test.ts']"]) {
    const files = fixture();
    files[path] = files[path].replace("['performance/**/*.test.ts']", include);
    assert.match(failures(files).join('\n'), /built\/native runtime contract/, include);
  }
});

test('rejects missing, wrong or overridden native performance externalization', () => {
  const path = 'apps/core/vitest.performance.config.ts';
  const pattern = /[/\\](?:apps|packages)[/\\][^/\\]+[/\\]dist[/\\]/.toString();
  for (const replacement of ['[]', '[/src/]', String.raw`[/\/apps\/[^/]+\/dist\//]`, `[${pattern}, /.*/]`]) {
    const files = fixture();
    files[path] = files[path].replace(`[${pattern}]`, replacement);
    assert.match(failures(files).join('\n'), /built\/native runtime contract/, replacement);
  }
  for (const extra of ['server: { deps: { external: [] } },', '...overrides,', 'projects: [],']) {
    const files = fixture();
    files[path] = files[path].replace('    maxWorkers: 1,', `    maxWorkers: 1,\n    ${extra}`);
    assert.match(failures(files).join('\n'), /built\/native runtime contract/, extra);
  }
});

test('rejects restored performance source aliases and dead configuration decoys', () => {
  const path = 'apps/core/vitest.performance.config.ts';
  const imported = fixture();
  imported[path] = "import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';\n" + imported[path];
  assert.match(failures(imported).join('\n'), /built\/native runtime contract/);
  for (const alias of ['workspaceSourceAliases(new URL("../../", import.meta.url))', '{ "@sapilume/core/contract": "../src/contract.ts" }']) {
    const files = fixture();
    files[path] = files[path].replace('  test: {', `  resolve: { alias: ${alias} },\n  test: {`);
    assert.match(failures(files).join('\n'), /built\/native runtime contract/, alias);
  }
  const decoy = fixture();
  decoy[path] = decoy[path].replace('export default defineConfig', 'const unused = defineConfig') + '\nexport default {};';
  assert.match(failures(decoy).join('\n'), /built\/native runtime contract/);
});

test('performance metadata mutations fail for skip, missing corpus and zero denominator', () => {
  const skipped = fixture();
  skipped['tests/performance/f1-control-center-benchmark.spec.ts'] = "test.skip('browser', () => {});\n";
  assert.match(failures(skipped).join('\n'), /only\/skip/);

  const missingCorpus = fixture();
  missingCorpus['apps/core/performance/f1-context-benchmark.test.ts'] = missingCorpus['apps/core/performance/f1-context-benchmark.test.ts'].replace(
    '500_000',
    '499_999',
  );
  assert.match(failures(missingCorpus).join('\n'), /corpus denominator/);

  const missingRunner = fixture();
  delete missingRunner['tests/performance/f1-control-center-benchmark.spec.ts'];
  assert.match(failures(missingRunner).join('\n'), /runner denominator/);
});
