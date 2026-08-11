import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeRepository, validateAnalysis, validateGovernance } from './p1-global-invariants-lib.mjs';

function packageJson(name, exports = undefined) {
  return JSON.stringify({ name, type: 'module', exports });
}

function fixture() {
  const files = {
    'package.json': JSON.stringify({ scripts: {
      'check:p1-global-invariants': 'node --test scripts/check-p1-global-invariants.test.mjs && node scripts/check-p1-global-invariants.mjs',
    } }),
    'README.md': '# Current P1R\n',
    'AGENTS.md': '# Current P1R\n',
    'apps/core/package.json': packageJson('@sapilume/core', {
      './contract': { types: './src/contract.ts', import: './dist/contract.js' },
    }),
    'apps/control-center/package.json': packageJson('@sapilume/control-center'),
    'packages/contracts/package.json': packageJson('@sapilume/contracts'),
    'vitest.workspace-source-aliases.ts': [
      'const aliases = [',
      "  ['@sapilume/core/contract', 'apps/core/src/contract.ts'],",
      '];',
    ].join('\n'),
    'apps/control-center/vitest.config.ts': [
      "import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';",
      'workspaceSourceAliases();',
    ].join('\n'),
    'apps/core/vitest.config.ts': [
      "import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';",
      'workspaceSourceAliases();',
    ].join('\n'),
    'apps/core/src/contract.ts': 'export const value = 1;\n',
    'apps/core/src/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
    'apps/core/src/b.ts': 'export const b = 1;\n',
    'apps/control-center/src/view.ts': "import { value } from '@sapilume/core/contract';\nexport const view = value;\n",
    'apps/core/performance/f1-context-benchmark.test.ts': [
      'const BATCH_COUNT = 10;',
      'const corpus = [300_000, 500_000, 250_000, 200_000];',
      "it('context batch', () => {});",
    ].join('\n'),
    'apps/core/performance/f1-hive-scale.test.ts': "it('hive', () => {});\n",
    'tests/performance/f1-control-center-benchmark.spec.ts': "test('browser', () => {});\n",
  };
  for (let version = 1; version <= 39; version += 1) {
    files[`db/migrations/${String(version).padStart(4, '0')}_fixture.sql`] = 'SELECT 1;\n';
  }
  return files;
}

function failures(files) {
  return validateAnalysis(analyzeRepository(files));
}

function p1r05Fixture() {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = [
    '-- sapilume-global-v1',
    'CREATE TABLE sl_schema_metadata (schema_family TEXT);',
    'CREATE TABLE sl_schema_migrations (version INTEGER);',
  ].join('\n');
  files['db/global-migrations/0002_source_contract.sql'] = 'SELECT 2;\n';
  const definition = JSON.parse(files['package.json']);
  definition.scripts['test:performance:p1-global:source'] = [
    'SAPILUME_SOURCE_PERFORMANCE_CASE=source vitest run performance/p1-global-source.test.ts',
    'SAPILUME_SOURCE_PERFORMANCE_CASE=cascade vitest run performance/p1-global-source.test.ts',
  ].join(' && ');
  files['package.json'] = JSON.stringify(definition);
  files['apps/core/performance/p1-global-source.test.ts'] = [
    "import { afterAll, it } from 'vitest';",
    "const expectedPerformanceCase = process.env['SAPILUME_SOURCE_PERFORMANCE_CASE'];",
    "const executedPerformanceCases = new Set();",
    "afterAll(() => { if (executedPerformanceCases.size !== 1) throw new Error('missing'); });",
    'const importBytes = 10 * 1024 * 1024;',
    'const sourceCount = 300_000;',
    'const overCap = 50_001;',
    "const receiptBytes = '界'.repeat(171);",
    "it.runIf(expectedPerformanceCase === 'source')('source', async () => {",
    "  executedPerformanceCases.add('source');",
    '  await measureConcurrentHttp(core, 3, 30, 32, operation);',
    "  database.run('DELETE FROM se_exact_quote_index');",
    '});',
    "it.runIf(expectedPerformanceCase === 'cascade')('cascade', async () => {",
    "  executedPerformanceCases.add('cascade');",
    "  database.exec('DROP INDEX cg_revision_evidence_source_basis');",
    '});',
  ].join('\n');
  files['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = [
    'export function commit(input, prepared) {',
    '  const canonical = input.canonicalBytes;',
    '  return this.repository.insertEvidenceSpans(',
    '    prepared.spans.map((span) => ({ ...span })),',
    '  );',
    '}',
  ].join('\n');
  return files;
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
  files['vitest.workspace-source-aliases.ts'] = files[
    'vitest.workspace-source-aliases.ts'
  ].replace("'@sapilume/core/contract'", "'@sapilume/core/missing'");
  assert.match(failures(files).join('\n'), /focused-test/);

  const typeOnly = fixture();
  typeOnly['apps/control-center/src/new.test.ts'] = "import type { value } from '@sapilume/core/contract';\n";
  assert.deepEqual(failures(typeOnly), []);
});

test('performance metadata mutations fail for skip, missing corpus and zero denominator', () => {
  const skipped = fixture();
  skipped['tests/performance/f1-control-center-benchmark.spec.ts'] = "test.skip('browser', () => {});\n";
  assert.match(failures(skipped).join('\n'), /only\/skip/);

  const missingCorpus = fixture();
  missingCorpus['apps/core/performance/f1-context-benchmark.test.ts'] = missingCorpus[
    'apps/core/performance/f1-context-benchmark.test.ts'
  ].replace('500_000', '499_999');
  assert.match(failures(missingCorpus).join('\n'), /corpus denominator/);

  const missingRunner = fixture();
  delete missingRunner['tests/performance/f1-control-center-benchmark.spec.ts'];
  assert.match(failures(missingRunner).join('\n'), /runner denominator/);
});

test('P1R-05 source mutations fail for zero-case runners, corpus drift and replaced byte owners', () => {
  assert.deepEqual(failures(p1r05Fixture()), []);

  const titleFiltered = p1r05Fixture();
  const filteredDefinition = JSON.parse(titleFiltered['package.json']);
  filteredDefinition.scripts['test:performance:p1-global:source'] += ' -t missing';
  titleFiltered['package.json'] = JSON.stringify(filteredDefinition);
  assert.match(failures(titleFiltered).join('\n'), /skip or select zero cases/);

  const missingCase = p1r05Fixture();
  missingCase['apps/core/performance/p1-global-source.test.ts'] = missingCase[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace("it.runIf(expectedPerformanceCase === 'cascade')", 'it');
  assert.match(failures(missingCase).join('\n'), /skip or select zero cases/);

  const smallerCorpus = p1r05Fixture();
  smallerCorpus['apps/core/performance/p1-global-source.test.ts'] = smallerCorpus[
    'apps/core/performance/p1-global-source.test.ts'
  ].replace('300_000', '299_999');
  assert.match(failures(smallerCorpus).join('\n'), /corpus denominator/);

  const textOwner = p1r05Fixture();
  textOwner['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] +=
    '\nconst canonicalText = input.canonicalBytes.toString();\n';
  assert.match(failures(textOwner).join('\n'), /byte owner/);

  const perSpan = p1r05Fixture();
  perSpan['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = [
    'export function commit(input, prepared) {',
    '  const canonical = input.canonicalBytes;',
    '  return prepared.spans.map((span) => this.repository.insertEvidenceSpans([{ ...span }]));',
    '}',
  ].join('\n');
  assert.match(failures(perSpan).join('\n'), /batched import/);

  const scanOwner = p1r05Fixture();
  scanOwner['apps/core/src/modules/source-evidence/source-evidence.ts'] =
    'export const resolveExactQuoteScan = () => [];\n';
  assert.match(failures(scanOwner).join('\n'), /scan path/);
});

test('global mode requires zero Project, SCC, GET repair, legacy, inheritance, large files and dist dependencies', () => {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = [
    '-- sapilume-global-v1',
    'CREATE TABLE IF NOT EXISTS sl_schema_metadata (schema_family TEXT);',
    'CREATE TABLE IF NOT EXISTS sl_schema_migrations (version INTEGER);',
  ].join('\n');
  files['apps/core/src/a.ts'] = "import { b } from './b.js';\nexport const projectId = 'p';\n";
  files['apps/core/src/b.ts'] = "import { a } from './a.js';\nexport const b = a;\n";
  files['apps/core/src/modules/cognition/new.ts'] = "export class CognitionNew extends CognitionOld {}\nexport const x = synchronizeForRead(1);\nexport const y = 'LEGACY_PROJECT';\n";
  files['apps/core/src/huge.ts'] = 'export const line = 1;\n'.repeat(801);
  files['vitest.workspace-source-aliases.ts'] = '';
  const text = failures(files).join('\n');
  for (const expected of ['Project', 'SCC', 'read repair', 'legacy', 'inheritance', '800 lines', 'workspace dist']) {
    assert.match(text, new RegExp(expected));
  }
});

test('global mode rejects a family without metadata and checksum ledger tables', () => {
  const files = fixture();
  for (const path of Object.keys(files)) if (path.startsWith('db/migrations/')) delete files[path];
  files['db/global-migrations/0001_global.sql'] = 'SELECT 1;\n';
  assert.match(failures(files).join('\n'), /checksum ledger metadata/);
});
