import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');
const CORE_AGENT_BOUNDARIES = Object.freeze([
  'src/adapters/agent-connector/agent-connector-binding.integration.test.ts',
  'src/adapters/agent-connector/agent-connector-gap-projection.test.ts',
  'src/adapters/loopback-http/agent-connector-routes.test.ts',
  'src/adapters/sqlite/judgment-feedback.integration.test.ts',
  'src/architecture/p2-agent-adapter-boundaries.test.ts',
  'src/architecture/import-cycles.test.ts',
  'src/modules/context/global-context.test.ts',
]);
const CONTROL_CENTER_COMMANDS = freezeCommands([
  [
    '--filter',
    '@sapilume/control-center',
    'exec',
    'vitest',
    'run',
    'src/pages/CognitionHivePage.test.tsx',
    'src/pages/CognitionWorkshopPage.test.tsx',
    'src/pages/SourcesPage.test.tsx',
    'src/features/agents/RunInspectorContent.test.tsx',
    'src/i18n.test.ts',
  ],
  [
    'exec',
    'playwright',
    'test',
    '--config',
    'playwright.config.ts',
    'tests/e2e/p5-judgment-standard.spec.ts',
    'tests/e2e/p5-judgment-review.spec.ts',
    'tests/e2e/p5-decision-support.spec.ts',
    'tests/e2e/p5-decision-envelope.spec.ts',
    'tests/e2e/p5-external-search-setup.spec.ts',
    'tests/e2e/p5-external-evidence-chain.spec.ts',
    'tests/e2e/control-center-reading.spec.ts',
    'tests/e2e/p6-problem-analysis.spec.ts',
    'tests/e2e/p6-learning-method.spec.ts',
    'tests/e2e/p6-capability-learning.spec.ts',
    'tests/e2e/p6-autonomy.spec.ts',
  ],
]);
const VITEST_TEST_FILTER = /(?:^|[\\/])[^\\/]+\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const WINDOWS_CI_FILTER_PACKAGE_ROOTS = Object.freeze({
  '@sapilume/agent-connector-bridge': 'packages/agent-connector-bridge',
  '@sapilume/control-center': 'apps/control-center',
  '@sapilume/core': 'apps/core',
});

export const WINDOWS_CI_TEST_FILTER_RECEIPT_FILENAME = 'windows-ci-test-filters.json';
export const WINDOWS_CI_TEST_FILTER_RECEIPT_SCHEMA = 'P2_WINDOWS_CI_TEST_FILTERS_V1';

function freezeCommands(commands) {
  return Object.freeze(commands.map((command) => Object.freeze([...command])));
}

export const WINDOWS_SHARED_PREFLIGHT_SUITE = 'shared-preflight';
export const WINDOWS_CODEX_REAL_APP_SERVER_TEST = 'src/adapters/codex/codex-app-server-real.integration.test.ts';
export const WINDOWS_CORE_COVERAGE_COMMAND = Object.freeze([
  '--filter',
  '@sapilume/core',
  'exec',
  'vitest',
  'run',
  '--coverage',
  '--maxWorkers=2',
  '--testTimeout=30000',
]);
export const WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS = 35 * 60_000;
export const WINDOWS_CORE_COVERAGE_SUITES = Object.freeze(['cline', 'hermes', 'openclaw', 'opencode']);
export const WINDOWS_CI_SUITE_COMMANDS = Object.freeze({
  'claude-code': freezeCommands([
    ['--filter', '@sapilume/claude-code-connector', 'test'],
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      'src/adapters/claude-code/claude-code-hook-installer.test.ts',
      'src/adapters/claude-code/claude-code-conversation-history-reader.test.ts',
      'src/adapters/claude-code/claude-code-native-history-source.test.ts',
      'src/adapters/claude-code/platform/claude-code-windows-ci.integration.test.ts',
      'src/platform/windows-native-claude-code.integration.test.ts',
      ...CORE_AGENT_BOUNDARIES,
      'src/main.test.ts',
    ],
  ]),
  cline: freezeCommands([['--filter', '@sapilume/cline-connector', 'test:coverage'], WINDOWS_CORE_COVERAGE_COMMAND]),
  codex: freezeCommands([
    ['--filter', '@sapilume/codex-connector', 'test'],
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      'src/adapters/codex/codex-cli-process.test.ts',
      'src/adapters/codex/codex-agent-catalog.integration.test.ts',
      'src/adapters/codex/codex-conversation-history-reader.test.ts',
      'src/adapters/codex/codex-native-history-source.test.ts',
      'src/adapters/codex/codex-rollout-history-source.test.ts',
      'src/adapters/codex/codex-session-end-watcher.test.ts',
      'src/adapters/codex/codex-platform-policy.test.ts',
      'src/adapters/codex/platform/windows-codex-probe.test.ts',
      'src/adapters/codex/platform/windows-process-identity.test.ts',
      'src/adapters/codex/codex-app-server-thread-client.test.ts',
      WINDOWS_CODEX_REAL_APP_SERVER_TEST,
      'src/adapters/codex/codex-plugin-probe.test.ts',
      'src/adapters/codex/codex-plugin-installer.test.ts',
      'src/adapters/codex/codex-windows-ci.integration.test.ts',
      'src/platform/windows-native-codex.integration.test.ts',
      'src/adapters/agent-connector/agent-connector-capability-exchange.test.ts',
      ...CORE_AGENT_BOUNDARIES,
    ],
  ]),
  'core-lifecycle': freezeCommands([
    [
      '--filter',
      '@sapilume/agent-connector-bridge',
      'exec',
      'vitest',
      'run',
      'src/core-client.windows-credential.test.ts',
      'src/windows-desktop.test.ts',
      'src/windows-core-service.test.ts',
      'src/windows-desktop.windows-ci.integration.test.ts',
    ],
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      'src/platform/windows-platform.test.ts',
      'src/composition/install-layout.test.ts',
      'src/composition/installation-lifecycle-store.test.ts',
      'src/composition/installation-lifecycle-coordinator.test.ts',
      'src/composition/installation-lifecycle-baseline.test.ts',
      'src/composition/legacy-data-generation-materializer.test.ts',
      'src/main-retirement-entry.test.ts',
      'src/adapters/sqlite/database-child-process-handshake.test.ts',
      'src/composition/installation-lifecycle-repair.test.ts',
      'src/composition/lifecycle-external-effects.test.ts',
      'src/composition/lifecycle-core-start.integration.test.ts',
      'src/architecture/p2-platform-owner-boundaries.test.ts',
      'src/adapters/loopback-http/judgment-routes.test.ts',
      'src/modules/source-evidence/external-evidence-search.test.ts',
      'src/adapters/external-search/public-web-transport.test.ts',
      'src/adapters/capability-runtime/quickjs-runtime.test.ts',
      'src/adapters/capability-runtime/quickjs-child.integration.test.ts',
      'src/adapters/capability-runtime/quickjs-packaged-runtime.test.ts',
      'src/adapters/capability-runtime/quickjs-bootstrap.test.ts',
      'src/modules/action/action-lifecycle.test.ts',
      'src/support/request-quiescence.test.ts',
      'src/modules/evolution/capability-learning-lifecycle.test.ts',
      'src/main.test.ts',
    ],
    ...CONTROL_CENTER_COMMANDS,
    ['test:p2-portable'],
    ['test:p2-lifecycle'],
    ['test:p2-restore'],
    ['test:p2-package'],
    ['test:p2-diagnostics'],
  ]),
  hermes: freezeCommands([['--filter', '@sapilume/hermes-connector', 'test:coverage'], WINDOWS_CORE_COVERAGE_COMMAND]),
  openclaw: freezeCommands([['--filter', '@sapilume/openclaw-connector', 'test:coverage'], WINDOWS_CORE_COVERAGE_COMMAND]),
  opencode: freezeCommands([['--filter', '@sapilume/opencode-connector', 'test:coverage'], WINDOWS_CORE_COVERAGE_COMMAND]),
});

export const WINDOWS_CI_SUITES = Object.freeze(Object.keys(WINDOWS_CI_SUITE_COMMANDS));
export const WINDOWS_AGENT_SUITES = Object.freeze(WINDOWS_CI_SUITES.filter((suite) => suite !== 'core-lifecycle'));
export const WINDOWS_CI_CELLS = Object.freeze([WINDOWS_SHARED_PREFLIGHT_SUITE, ...WINDOWS_CI_SUITES]);
/** P5's nine logical cells reuse the existing Windows workflow and its eight P2 jobs. */
export const P5_WINDOWS_PLATFORM_CELLS = Object.freeze([
  { cell: 'shared-preflight', suite: WINDOWS_SHARED_PREFLIGHT_SUITE, commands: freezeCommands([['check:p2-windows-shared-preflight']]) },
  { cell: 'core-lifecycle-search-safety', suite: 'core-lifecycle', commands: freezeCommands([WINDOWS_CI_SUITE_COMMANDS['core-lifecycle'][1]]) },
  { cell: 'control-center-render-a11y', suite: 'core-lifecycle', commands: CONTROL_CENTER_COMMANDS },
  ...WINDOWS_AGENT_SUITES.map((suite) => ({ cell: suite, suite, commands: WINDOWS_CI_SUITE_COMMANDS[suite] })),
]);
export const WINDOWS_CI_PROCESS_STAGE_MANIFEST = Object.freeze(
  Object.fromEntries(
    WINDOWS_CI_CELLS.map((cell) => [
      cell,
      Object.freeze(
        cell === WINDOWS_SHARED_PREFLIGHT_SUITE
          ? ['install', 'preflight']
          : cell === 'core-lifecycle'
            ? ['install', 'browser', 'agent', 'suite']
            : ['install', 'agent', 'suite'],
      ),
    ]),
  ),
);
export const WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS = Object.freeze(
  Object.fromEntries(
    Object.entries(WINDOWS_CI_PROCESS_STAGE_MANIFEST).map(([cell, stages]) => {
      const deadlines = { install: 600_000, preflight: 2_700_000, browser: 600_000, agent: 900_000, suite: cell === 'core-lifecycle' ? 3_600_000 : 2_700_000 };
      return [cell, Object.freeze(Object.fromEntries(stages.map((stage) => [stage, deadlines[stage]])))];
    }),
  ),
);

export function windowsCiCommandTimeoutMs(command) {
  return JSON.stringify(command) === JSON.stringify(WINDOWS_CORE_COVERAGE_COMMAND) ? WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS : undefined;
}

export function assertWindowsCiSuiteCommands(suite, commands, fail) {
  if (!WINDOWS_CI_SUITES.includes(suite) || !Array.isArray(commands) || commands.length === 0) {
    fail(`suite ${suite ?? '<missing>'} has no canonical command denominator`);
  }
  for (const command of commands) {
    if (!Array.isArray(command) || command.length === 0 || command.some((value) => typeof value !== 'string' || value.length === 0)) {
      fail(`suite ${suite} contains an empty command`);
    }
    const invocation = command.join(' ');
    if (!/(?:^|:|\s)(?:check:p2|test|vitest)(?::|\s|$)/u.test(invocation)) fail(`suite ${suite} contains a command with no test owner`);
    if (/passWithNoTests|allowNoTests|--runInBand=false|\|\|\s*true/iu.test(invocation)) fail(`suite ${suite} contains a zero-test bypass`);
  }
}

function commandTestFilters(suite, command, fail) {
  const vitestIndex = command.indexOf('vitest');
  if (vitestIndex < 0) return [];
  if (command[vitestIndex + 1] !== 'run') fail(`suite ${suite} contains a non-canonical Vitest invocation`);
  const filters = [];
  for (const argument of command.slice(vitestIndex + 2)) {
    if (argument.startsWith('-')) continue;
    if (!VITEST_TEST_FILTER.test(argument)) fail(`suite ${suite} contains an unowned Vitest argument: ${argument}`);
    filters.push(argument);
  }
  return filters;
}

export function resolveWindowsCiSuiteTestFiles(suite, commands, fail, repositoryRoot = REPOSITORY_ROOT, requireTracked = false) {
  const root = resolve(repositoryRoot);
  const files = [];
  const seen = new Set();
  for (const command of commands) {
    const filters = commandTestFilters(suite, command, fail);
    if (filters.length === 0) continue;
    const packageIndex = command.indexOf('--filter');
    const packageName = packageIndex < 0 ? undefined : command[packageIndex + 1];
    const packageRoot = WINDOWS_CI_FILTER_PACKAGE_ROOTS[packageName];
    if (packageRoot === undefined) fail(`suite ${suite} has no package root for explicit test filters: ${packageName ?? '<missing>'}`);
    for (const filter of filters) {
      const absolute = resolve(root, packageRoot, filter);
      const repositoryRelative = relative(root, absolute);
      if (repositoryRelative.startsWith(`..${sep}`) || repositoryRelative === '..' || isAbsolute(repositoryRelative)) {
        fail(`suite ${suite} test filter escapes the repository: ${filter}`);
      }
      const canonical = repositoryRelative.split(sep).join('/');
      let metadata;
      try {
        metadata = lstatSync(absolute);
      } catch {
        fail(`suite ${suite} test filter is missing: ${canonical}`);
        continue;
      }
      if (!metadata.isFile() || metadata.isSymbolicLink()) fail(`suite ${suite} test filter is not a regular file: ${canonical}`);
      if (seen.has(canonical)) fail(`suite ${suite} test filter is duplicated: ${canonical}`);
      seen.add(canonical);
      files.push(canonical);
    }
  }
  if (requireTracked && files.length > 0) {
    const tracked = spawnSync('git', ['ls-files', '--cached', '-z', '--', ...files], { cwd: root, encoding: 'utf8' });
    if (tracked.status !== 0) fail(`suite ${suite} could not resolve tracked test filters`);
    const trackedFiles = new Set(tracked.stdout.split('\0').filter(Boolean));
    for (const file of files) {
      if (!trackedFiles.has(file)) fail(`suite ${suite} test filter is not tracked: ${file}`);
    }
  }
  return Object.freeze(files);
}

function testFilterReceiptBytes(suite, files) {
  return Buffer.from(`${JSON.stringify({ schema: WINDOWS_CI_TEST_FILTER_RECEIPT_SCHEMA, suite, files })}\n`, 'utf8');
}

export function writeWindowsCiSuiteTestFilterReceipt(suite, commands, fail, evidenceDirectory, repositoryRoot = REPOSITORY_ROOT) {
  const files = resolveWindowsCiSuiteTestFiles(suite, commands, fail, repositoryRoot, true);
  const bytes = testFilterReceiptBytes(suite, files);
  const path = join(evidenceDirectory, WINDOWS_CI_TEST_FILTER_RECEIPT_FILENAME);
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const failures = [];
  try {
    if (writeSync(descriptor, bytes) !== bytes.length) fail(`suite ${suite} test-filter receipt write was short`);
    fsyncSync(descriptor);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'file operation and handle close failed');
      throw error;
    }
  }
  return { path, files };
}

export function verifyWindowsCiSuiteTestFilterReceipt(suite, commands, fail, evidenceDirectory, repositoryRoot = REPOSITORY_ROOT) {
  const path = join(evidenceDirectory, WINDOWS_CI_TEST_FILTER_RECEIPT_FILENAME);
  let metadata;
  try {
    metadata = lstatSync(path);
  } catch {
    fail(`suite ${suite} test-filter receipt is missing`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail(`suite ${suite} test-filter receipt is not a regular file`);
  const bytes = readFileSync(path);
  const files = resolveWindowsCiSuiteTestFiles(suite, commands, fail, repositoryRoot, true);
  if (!bytes.equals(testFilterReceiptBytes(suite, files))) fail(`suite ${suite} test-filter receipt differs from the canonical command denominator`);
  return Object.freeze({ fileCount: files.length, inventorySha256: createHash('sha256').update(bytes).digest('hex') });
}

export function assertWindowsCiContract(fail, suiteCommands = WINDOWS_CI_SUITE_COMMANDS) {
  const suites = Object.keys(suiteCommands);
  if (suites.length !== 7 || new Set(suites).size !== suites.length) fail('Windows CI must contain exactly seven unique suite cells');
  for (const suite of suites) {
    assertWindowsCiSuiteCommands(suite, suiteCommands[suite], fail);
    resolveWindowsCiSuiteTestFiles(suite, suiteCommands[suite], fail);
  }
  if (WINDOWS_CI_CELLS.length !== 8 || new Set(WINDOWS_CI_CELLS).size !== 8) fail('Windows CI must contain exactly one preflight and seven suites');
  if (JSON.stringify(Object.keys(WINDOWS_CI_PROCESS_STAGE_MANIFEST)) !== JSON.stringify(WINDOWS_CI_CELLS)) {
    fail('Windows process-stage manifest must own the canonical 1+7 cells exactly once');
  }
  if (JSON.stringify(WINDOWS_CI_CELLS) !== JSON.stringify(Object.keys(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS))) {
    fail('Windows process-stage deadlines differ from the canonical stage manifest');
  }
  for (const [cell, stages] of Object.entries(WINDOWS_CI_PROCESS_STAGE_MANIFEST)) {
    if (stages.length === 0 || new Set(stages).size !== stages.length) fail(`Windows cell ${cell} has no exact process-stage denominator`);
    if (JSON.stringify(stages) !== JSON.stringify(Object.keys(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[cell]))) {
      fail(`Windows cell ${cell} deadlines differ from its process-stage denominator`);
    }
    for (const stage of stages) {
      if (!Number.isSafeInteger(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[cell][stage]) || WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[cell][stage] < 1) {
        fail(`Windows process stage ${stage} has no finite deadline`);
      }
    }
  }
  const codexArguments = suiteCommands.codex?.flat() ?? [];
  if (codexArguments.filter((argument) => argument === WINDOWS_CODEX_REAL_APP_SERVER_TEST).length !== 1) {
    fail('Codex Windows cell must execute its real app-server integration exactly once');
  }
  const expectedCoreCoverage = JSON.stringify(WINDOWS_CORE_COVERAGE_COMMAND);
  for (const suite of WINDOWS_CORE_COVERAGE_SUITES) {
    if (suiteCommands[suite]?.filter((command) => JSON.stringify(command) === expectedCoreCoverage).length !== 1) {
      fail(`Windows cell ${suite} must execute the resource-bounded Core coverage denominator exactly once`);
    }
  }
  const coreCoverageCount = Object.values(suiteCommands)
    .flat()
    .filter((command) => JSON.stringify(command) === expectedCoreCoverage).length;
  if (coreCoverageCount !== WINDOWS_CORE_COVERAGE_SUITES.length) {
    fail('resource-bounded Core coverage must not be duplicated outside its four owning Windows cells');
  }
  if (WINDOWS_CORE_COVERAGE_SUITES.some((suite) => WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS >= WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[suite].suite)) {
    fail('resource-bounded Core coverage deadline must remain inside the owning suite-stage deadline');
  }
}
