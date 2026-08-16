import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BASELINE_BLUEPRINT_COMMIT,
  BASELINE_CONTRACT_VERSION,
  BASELINE_PRODUCT_COMMIT,
  BASELINE_SCHEMA_VERSION,
  cyclicComponents,
  GCS_DIFF_CHECK_COMMAND,
  isTestPath,
  matchingGateCommands,
  parseChecksumManifest,
  parseStatusPaths,
  REQUIRED_GCS_GATE_COMMANDS,
  runRequiredGates,
  validateGlobalCognitionInventory,
  workspaceExportTargets,
} from './check-global-cognition-cutover.mjs';

const projectFile = {
  path: 'apps/core/src/modules/user-control/user-control.ts',
  owner: 'UserControl',
  occurrences: 4,
  lines: [10, 20, 30, 40],
};

function baselineSnapshot() {
  return {
    mode: 'baseline',
    product: {
      baselineCommit: BASELINE_PRODUCT_COMMIT,
      baselineIsAncestor: true,
      changedPaths: [
        'docs/f1-standing-receipt.json',
        'docs/global-cognition-space-execution-record.md',
        'package.json',
        'scripts/check-global-cognition-cutover.mjs',
        'scripts/check-global-cognition-cutover.test.mjs',
      ],
      worktreePaths: [],
      pinnedArtifacts: { valid: true, failures: [] },
    },
    blueprint: {
      baselineCommit: BASELINE_BLUEPRINT_COMMIT,
      baselineIsAncestor: true,
      changedPaths: [],
      worktreePaths: [],
      baselineIntegrity: { valid: true },
      integrity: { valid: true, failures: [] },
    },
    schema: {
      latestVersion: BASELINE_SCHEMA_VERSION,
      versions: Array.from({ length: BASELINE_SCHEMA_VERSION }, (_, index) => index + 1),
    },
    contractVersion: BASELINE_CONTRACT_VERSION,
    projectReferences: {
      production: [projectFile],
      tests: [{ ...projectFile, path: 'apps/core/src/modules/user-control/user-control.test.ts' }],
      historyMigrations: [{ ...projectFile, path: 'db/migrations/0004_projects_and_data_uses.sql' }],
      blueprint: [{ ...projectFile, path: 'CONTEXT.md' }],
    },
    productionBaseline: {
      fileCount: 1,
      occurrenceCount: 4,
      digest: 'a'.repeat(64),
      owners: { UserControl: { files: 1, occurrences: 4 } },
    },
    expectedProductionBaseline: {
      fileCount: 1,
      occurrenceCount: 4,
      digest: 'a'.repeat(64),
      owners: { UserControl: { files: 1, occurrences: 4 } },
    },
    dependencyGraph: { files: 1, edges: 0, workspaceEdges: 0, stronglyConnectedComponents: [] },
    expectedDependencyGraph: { files: 1, edges: 0, workspaceEdges: 0, stronglyConnectedComponents: [] },
    gateCommands: [...REQUIRED_GCS_GATE_COMMANDS],
    gateResults: REQUIRED_GCS_GATE_COMMANDS.slice(1).map((command) => ({ command, outcome: 'PASS' })),
  };
}

test('baseline mode accepts the exact Project-scoped production inventory without calling it cut over', () => {
  assert.deepEqual(validateGlobalCognitionInventory(baselineSnapshot()), []);
});

test('baseline mode rejects even a lower Project reference count instead of accepting a partial hidden cutover', () => {
  const snapshot = baselineSnapshot();
  snapshot.productionBaseline.occurrenceCount -= 1;
  assert.match(validateGlobalCognitionInventory(snapshot).join('\n'), /production Project inventory drift/);
});

test('baseline mode rejects an unreviewed production path after the frozen product commit', () => {
  const snapshot = baselineSnapshot();
  snapshot.product.changedPaths.push('apps/core/src/modules/context/context.ts');
  assert.match(validateGlobalCognitionInventory(snapshot).join('\n'), /outside GCS-00 boundary/);
});

test('baseline mode rejects schema, connector contract, blueprint integrity and dependency cycle drift', () => {
  const mutations = [
    [(snapshot) => { snapshot.schema.latestVersion = 40; }, /schema 39/],
    [(snapshot) => { snapshot.contractVersion = 12; }, /contract 11/],
    [(snapshot) => { snapshot.blueprint.integrity.valid = false; snapshot.blueprint.integrity.failures = ['missing']; }, /blueprint integrity/],
    [(snapshot) => { snapshot.product.pinnedArtifacts = { valid: false, failures: ['changed'] }; }, /pinned product artifacts/],
    [(snapshot) => { snapshot.dependencyGraph.stronglyConnectedComponents = [['a.ts', 'b.ts']]; }, /dependency graph drift/],
  ];
  for (const [mutate, expected] of mutations) {
    const snapshot = baselineSnapshot();
    mutate(snapshot);
    assert.match(validateGlobalCognitionInventory(snapshot).join('\n'), expected);
  }
});

test('baseline mode rejects missing, duplicate or invented gate commands', () => {
  for (const commands of [
    REQUIRED_GCS_GATE_COMMANDS.slice(1),
    [...REQUIRED_GCS_GATE_COMMANDS, REQUIRED_GCS_GATE_COMMANDS[0]],
    REQUIRED_GCS_GATE_COMMANDS.map((command, index) => index === 0 ? 'echo pass' : command),
  ]) {
    const snapshot = baselineSnapshot();
    snapshot.gateCommands = commands;
    assert.match(validateGlobalCognitionInventory(snapshot).join('\n'), /exact GCS gate command set/);
  }
});

test('repository gate discovery rejects a real package script replaced by a no-op', () => {
  const scripts = {
    'check:gcs-cutover': 'node --test scripts/check-global-cognition-cutover.test.mjs && node scripts/check-global-cognition-cutover.mjs',
    'check:f1-standing': 'node --test scripts/check-f1-standing.test.mjs && node scripts/check-f1-standing.mjs',
    build: 'pnpm -r build',
    typecheck: 'pnpm -r typecheck && tsc -p tsconfig.e2e.json',
    test: 'pnpm -r build && pnpm -r --if-present test',
    'test:e2e': 'pnpm build && playwright test',
    'test:performance': 'pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts && pnpm build && pnpm exec playwright test --config=playwright.performance.config.ts',
  };
  assert.deepEqual(matchingGateCommands(scripts), REQUIRED_GCS_GATE_COMMANDS);
  scripts['check:gcs-cutover'] = 'echo pass';
  assert.deepEqual(matchingGateCommands(scripts), REQUIRED_GCS_GATE_COMMANDS.filter((command) => command !== 'pnpm check:gcs-cutover'));
  scripts['check:gcs-cutover'] = 'node --test scripts/check-global-cognition-cutover.test.mjs && node scripts/check-global-cognition-cutover.mjs';
  scripts.test = 'echo pass';
  assert.deepEqual(matchingGateCommands(scripts), REQUIRED_GCS_GATE_COMMANDS.filter((command) => command !== 'pnpm test'));
});

test('gate runner executes every child gate and exposes a real command failure', () => {
  const executed = [];
  const results = runRequiredGates((command) => {
    executed.push(command);
    if (command === 'pnpm test') throw new Error('test failed');
  });
  assert.deepEqual(executed, REQUIRED_GCS_GATE_COMMANDS.slice(1));
  assert.equal(executed.at(-1), GCS_DIFF_CHECK_COMMAND);
  assert.equal(results.find((result) => result.command === 'pnpm test')?.outcome, 'FAIL');
  const snapshot = baselineSnapshot();
  snapshot.gateResults = results;
  assert.match(validateGlobalCognitionInventory(snapshot).join('\n'), /every required GCS child gate/);
});

test('real macOS integration files stay outside the production denominator', () => {
  assert.equal(isTestPath('apps/core/src/platform/macos-real.integration.ts'), true);
});

test('porcelain parser preserves the first path byte for staged and unstaged files', () => {
  assert.deepEqual(parseStatusPaths(' M 00-blueprint.md\nM  docs/record.md\n'), ['00-blueprint.md', 'docs/record.md']);
});

test('dependency cycle detector treats a self import as an SCC', () => {
  assert.deepEqual(cyclicComponents(new Map([['self.ts', ['self.ts']]])), [['self.ts']]);
});

test('workspace export resolver maps cross-package imports to production source files', () => {
  const targets = workspaceExportTargets();
  assert.match(targets.get('@sapilume/contracts/agent-connector-contract') ?? '', /packages\/contracts\/src\/agent-connector-contract\.ts$/);
  assert.match(targets.get('@sapilume/contracts/codex-connector-extension-contract') ?? '', /packages\/contracts\/src\/codex-connector-extension-contract\.ts$/);
});

test('blueprint checksum parser rejects an empty denominator and parent traversal', () => {
  assert.match(parseChecksumManifest('', ['manifest.json']).failures.join('\n'), /exact active tracked file set/);
  const traversal = `${'a'.repeat(64)}  ./../outside.txt\n`;
  const failures = parseChecksumManifest(traversal, ['manifest.json']).failures.join('\n');
  assert.match(failures, /unsafe or duplicate checksum path/);
  assert.match(failures, /exact active tracked file set/);
});

test('cutover mode requires zero production Project owners but preserves categorized history and tests', () => {
  const snapshot = baselineSnapshot();
  snapshot.mode = 'cutover';
  snapshot.schema.latestVersion = 40;
  snapshot.schema.versions.push(40);
  snapshot.contractVersion = 12;
  snapshot.projectReferences.production = [];
  snapshot.productionBaseline = {
    fileCount: 0,
    occurrenceCount: 0,
    digest: '0'.repeat(64),
    owners: {},
  };
  snapshot.dependencyGraph = { files: 1, edges: 0, workspaceEdges: 0, stronglyConnectedComponents: [] };
  assert.deepEqual(validateGlobalCognitionInventory(snapshot), []);

  snapshot.projectReferences.production = [projectFile];
  snapshot.productionBaseline = {
    fileCount: 1,
    occurrenceCount: 4,
    digest: 'a'.repeat(64),
    owners: { UserControl: { files: 1, occurrences: 4 } },
  };
  assert.match(validateGlobalCognitionInventory(snapshot).join('\n'), /cutover.*production Project owner/i);
});

test('both modes reject non-contiguous migrations and non-ancestor frozen commits', () => {
  const snapshot = baselineSnapshot();
  snapshot.schema.versions.splice(10, 1);
  snapshot.product.baselineIsAncestor = false;
  snapshot.blueprint.baselineIsAncestor = false;
  const failures = validateGlobalCognitionInventory(snapshot).join('\n');
  assert.match(failures, /migration sequence/);
  assert.match(failures, /product baseline/);
  assert.match(failures, /blueprint baseline/);
});
